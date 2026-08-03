import express from 'express';
import crypto from 'crypto';
import pb from '../utils/pocketbaseClient.js';
import logger from '../utils/logger.js';
import { authMiddleware } from '../middleware/auth.js';

const router = express.Router();

// ─── Konfigurasi Duitku ───────────────────────────────────────────────────────
const DUITKU_MERCHANT_CODE = process.env.DUITKU_MERCHANT_CODE;
const DUITKU_API_KEY = process.env.DUITKU_API_KEY;
const DUITKU_IS_PRODUCTION = process.env.DUITKU_IS_PRODUCTION === 'true';

const DUITKU_INQUIRY_URL = DUITKU_IS_PRODUCTION
  ? 'https://passport.duitku.com/webapi/api/merchant/v2/inquiry'
  : 'https://sandbox.duitku.com/webapi/api/merchant/v2/inquiry';
const DUITKU_STATUS_URL = DUITKU_IS_PRODUCTION
  ? 'https://passport.duitku.com/webapi/api/merchant/transactionStatus'
  : 'https://sandbox.duitku.com/webapi/api/merchant/transactionStatus';

// Kode metode pembayaran Duitku (lihat https://docs.duitku.com/api/id/#metode-pembayaran).
// Catatan: Duitku tidak punya kode khusus untuk GoPay sebagai H2H payment method
// (beda dengan OVO/DANA/ShopeePay yang punya kode sendiri) — GoPay hanya bisa
// diakses lewat scan QRIS, jadi dipetakan ke kode QRIS (SP) juga.
const PAYMENT_METHOD_MAP = {
  bca: 'BC',      // BCA Virtual Account
  mandiri: 'M2',  // Mandiri Virtual Account
  qris: 'SP',     // QRIS (ShopeePay QRIS, bisa di-scan semua e-wallet krn QRIS interoperable)
  gopay: 'SP',    // Tidak ada kode khusus GoPay, fallback ke QRIS
  cc: 'VC',       // Kartu Kredit/Debit (Visa/Mastercard/JCB)
};

// URL publik API kita sendiri (API di-proxy Nginx di path /api/ pada domain yang sama)
const PUBLIC_API_URL = `${(process.env.PUBLIC_CALLBACK_URL || 'https://vityuu.id').replace(/\/$/, '')}/api`;
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://vityuu.id';

// ─── Helper: Potong nama produk ──────────────────────────────────────────────
const truncateName = (name, maxLength = 50) => {
  if (!name) return 'Produk';
  return name.length > maxLength ? name.substring(0, maxLength - 3) + '...' : name;
};

// ─── POST /payment/create-transaction ────────────────────────────────────────
router.post('/create-transaction', authMiddleware, async (req, res) => {
  try {
    const { order_id, amount, payment_method, customer_details, item_details, shipping_data } = req.body;
    const userId = req.user.id;

    if (!order_id || !amount || !payment_method) {
      return res.status(400).json({ success: false, error: 'order_id, amount, payment_method wajib diisi' });
    }

    // ── SIMPAN SHIPPING DATA KE DATABASE ──
    if (shipping_data) {
      try {
        let existingOrder = null;
        const orders = await pb.collection('orders').getList(1, 1, {
          filter: `nomor_pesanan = "${order_id}"`,
          $autoCancel: false,
        });
        if (orders.items.length > 0) {
          existingOrder = orders.items[0];
        }

        const fullAddress = [
          shipping_data.alamat || '',
          shipping_data.kota || '',
          shipping_data.provinsi || '',
          shipping_data.kode_pos || ''
        ].filter(Boolean).join(', ');

        const orderPayload = {
          nomor_pesanan: order_id,
          user_id: userId,
          nama_penerima: shipping_data.nama || shipping_data.nama_lengkap || '',
          alamat_pengiriman: fullAddress || shipping_data.alamat || '',
          nomor_telepon_penerima: shipping_data.telepon || shipping_data.nomor_telepon || '',
          total_harga: amount,
          status_pembayaran: 'pending',
          status_pesanan: 'pending',
          items: JSON.stringify(item_details || [])
        };

        if (existingOrder) {
          await pb.collection('orders').update(existingOrder.id, orderPayload, { $autoCancel: false });
          logger.info(`✅ Shipping data updated for order ${order_id}`);
        } else {
          await pb.collection('orders').create(orderPayload, { $autoCancel: false });
          logger.info(`✅ New order created for ${order_id}`);
        }
      } catch (dbErr) {
        logger.error('Gagal simpan shipping data:', dbErr.message);
      }
    }

    // ── COD: tidak lewat gateway sama sekali ──
    if (payment_method === 'cod') {
      await pb.collection('payment_transactions').create({
        order_id,
        user_id: userId,
        transaction_id: order_id,
        amount,
        payment_method: 'cod',
        status: 'pending',
      }, { $autoCancel: false }).catch(e => logger.warn('Gagal simpan transaksi COD:', e.message));

      await updateOrderStatus(order_id, 'pending', 'processing');
      return res.json({ success: true, payment_type: 'cod' });
    }

    // ── FIX: Hitung ulang total & potong nama produk ──
    // CATATAN: Duitku memvalidasi paymentAmount = SUM(itemDetails[].price) TANPA
    // mengalikan quantity (quirk di sisi mereka). Jadi price dikirim sebagai harga
    // total per baris (unit_price * qty) dan quantity selalu 1.
    let totalFromItems = 0;
    const fixedItemDetails = (item_details || []).map(item => {
      const unitPrice = Math.round(item.price || 0);
      const qty = item.quantity || 1;
      const lineTotal = unitPrice * qty;
      totalFromItems += lineTotal;
      return {
        name: truncateName(qty > 1 ? `${item.name || 'Produk'} x${qty}` : (item.name || 'Produk'), 50),
        price: lineTotal,
        quantity: 1,
      };
    });

    // ── TAMBAHKAN ONGKIR ──
    const shippingCost = 15000;
    fixedItemDetails.push({ name: 'Ongkos Kirim', price: shippingCost, quantity: 1 });
    totalFromItems += shippingCost;

    const finalGrossAmount = Math.round(totalFromItems);

    logger.info(`💰 Amount from request: ${Math.round(amount)}, Gross amount (dipakai): ${finalGrossAmount}`);

    // ── Validasi & petakan payment_method ke kode Duitku ──
    const duitkuPaymentMethod = PAYMENT_METHOD_MAP[payment_method];
    if (!duitkuPaymentMethod) {
      return res.status(400).json({ success: false, error: `Metode pembayaran '${payment_method}' tidak dikenali` });
    }

    // ── Signature Duitku (HMAC-SHA256, format terbaru per docs.duitku.com):
    // stringToSign = merchantCode + merchantOrderId + paymentAmount
    // signature    = HMAC_SHA256(stringToSign, apiKey) ──
    const stringToSign = `${DUITKU_MERCHANT_CODE}${order_id}${finalGrossAmount}`;
    const signature = crypto
      .createHmac('sha256', DUITKU_API_KEY)
      .update(stringToSign)
      .digest('hex');

    const duitkuPayload = {
      merchantCode: DUITKU_MERCHANT_CODE,
      paymentAmount: finalGrossAmount,
      paymentMethod: duitkuPaymentMethod,
      merchantOrderId: order_id,
      productDetails: `Pesanan Vityuu ${order_id}`,
      customerVaName: customer_details?.first_name || 'Pelanggan',
      email: customer_details?.email || 'customer@vityuu.com',
      phoneNumber: customer_details?.phone || '08123456789',
      itemDetails: fixedItemDetails,
      customerDetail: {
        firstName: customer_details?.first_name || 'Pelanggan',
        lastName: customer_details?.last_name || '',
        email: customer_details?.email || 'customer@vityuu.com',
        phoneNumber: customer_details?.phone || '08123456789',
      },
      callbackUrl: `${PUBLIC_API_URL}/payment/notification`,
      returnUrl: `${FRONTEND_URL}/checkout/success`,
      expiryPeriod: 1440, // menit (24 jam)
      signature,
    };

    logger.info(`📦 Duitku payload:`, JSON.stringify(duitkuPayload, null, 2));

    const duitkuRes = await fetch(DUITKU_INQUIRY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(duitkuPayload),
    });

    const duitkuData = await duitkuRes.json();

    if (!duitkuRes.ok || !duitkuData.paymentUrl) {
      logger.error('Duitku error:', JSON.stringify(duitkuData));
      return res.status(502).json({ success: false, error: 'Gagal membuat transaksi Duitku', details: duitkuData });
    }

    try {
      await pb.collection('payment_transactions').create({
        order_id,
        user_id: userId,
        transaction_id: duitkuData.reference,
        amount: finalGrossAmount,
        payment_method,
        status: 'pending',
        gateway_response: JSON.stringify(duitkuData),
      }, { $autoCancel: false });
    } catch (dbErr) {
      logger.warn('Gagal simpan payment_transactions:', dbErr.message);
    }

    logger.info(`✅ Duitku transaction created for order ${order_id}, reference ${duitkuData.reference}`);

    res.json({
      success: true,
      reference: duitkuData.reference,
      redirect_url: duitkuData.paymentUrl,
    });

  } catch (error) {
    logger.error('create-transaction error:', error.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ─── POST /payment/notification (callback dari Duitku) ───────────────────────
router.post('/notification', express.json(), async (req, res) => {
  try {
    const notif = req.body;
    logger.info('Duitku notification:', JSON.stringify(notif));

    const { merchantOrderId, amount, resultCode, reference, signature } = notif;

    // Signature callback Duitku (HMAC-SHA256, format terbaru):
    // stringToSign = merchantCode + amount + merchantOrderId
    // signature    = HMAC_SHA256(stringToSign, apiKey)
    const expected = crypto
      .createHmac('sha256', DUITKU_API_KEY)
      .update(`${DUITKU_MERCHANT_CODE}${amount}${merchantOrderId}`)
      .digest('hex');

    if (signature !== expected) {
      logger.warn(`Signature tidak valid untuk order ${merchantOrderId}`);
      return res.status(403).send('BAD SIGNATURE');
    }

    // resultCode Duitku: "00" = sukses/lunas, selain itu = gagal
    let paymentStatus = 'failed';
    let orderStatus = 'cancelled';
    let orderPesanan = 'cancelled';

    if (resultCode === '00') {
      paymentStatus = 'success';
      orderStatus = 'processing';
      orderPesanan = 'processing';
    }

    try {
      const txList = await pb.collection('payment_transactions').getList(1, 1, {
        filter: `order_id = "${merchantOrderId}"`,
        $autoCancel: false,
      });
      if (txList.items.length > 0) {
        await pb.collection('payment_transactions').update(txList.items[0].id, {
          status: paymentStatus,
          transaction_id: reference || txList.items[0].transaction_id,
          gateway_response: JSON.stringify(notif),
        }, { $autoCancel: false });
        logger.info(`payment_transactions updated: ${txList.items[0].id} → ${paymentStatus}`);
      } else {
        await pb.collection('payment_transactions').create({
          order_id: merchantOrderId,
          transaction_id: reference || merchantOrderId,
          amount: parseFloat(amount),
          payment_method: 'duitku',
          status: paymentStatus,
          gateway_response: JSON.stringify(notif),
        }, { $autoCancel: false });
        logger.info(`payment_transactions dibuat baru untuk order ${merchantOrderId}`);
      }
    } catch (err) {
      logger.error('Gagal update payment_transactions:', err.message);
    }

    await updateOrderStatus(merchantOrderId, orderStatus, orderPesanan);

    // Duitku expects literal text "SUCCESS" (bukan JSON) sebagai tanda callback diterima
    res.send('SUCCESS');
  } catch (error) {
    logger.error('Notification error:', error.message);
    res.status(500).send('ERROR');
  }
});

// ─── GET /payment/status/:orderId ────────────────────────────────────────────
router.get('/status/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    let localStatus = null;
    let orderData = null;

    try {
      const txList = await pb.collection('payment_transactions').getList(1, 1, {
        filter: `order_id = "${orderId}"`,
        $autoCancel: false,
      });
      if (txList.items.length > 0) localStatus = txList.items[0].status;
    } catch (e) {
      logger.warn('Gagal ambil status lokal:', e.message);
    }

    try {
      const orders = await pb.collection('orders').getList(1, 1, {
        filter: `nomor_pesanan = "${orderId}"`,
        $autoCancel: false,
      });
      if (orders.items.length > 0) {
        const o = orders.items[0];
        orderData = {
          nama_penerima: o.nama_penerima || '',
          alamat_pengiriman: o.alamat_pengiriman || '',
          nomor_telepon_penerima: o.nomor_telepon_penerima || '',
          total_harga: o.total_harga || 0,
          status_pembayaran: o.status_pembayaran || '',
          status_pesanan: o.status_pesanan || '',
        };
      }
    } catch (e) {
      logger.warn('Gagal ambil order data:', e.message);
    }

    let duitkuStatus = null;
    try {
      // Signature cek status (HMAC-SHA256): stringToSign = merchantCode + merchantOrderId
      const statusSignature = crypto
        .createHmac('sha256', DUITKU_API_KEY)
        .update(`${DUITKU_MERCHANT_CODE}${orderId}`)
        .digest('hex');

      const dtRes = await fetch(DUITKU_STATUS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchantCode: DUITKU_MERCHANT_CODE,
          merchantOrderId: orderId,
          signature: statusSignature,
        }),
      });
      if (dtRes.ok) {
        const dtData = await dtRes.json();
        duitkuStatus = dtData.statusMessage;
      }
    } catch (e) {
      logger.warn('Gagal ambil status Duitku:', e.message);
    }

    res.json({
      order_id: orderId,
      local_status: localStatus,
      duitku_status: duitkuStatus,
      order_data: orderData
    });
  } catch (error) {
    logger.error('Status check error:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── GET /payment/order/:orderId ─────────────────────────────────────────────
router.get('/order/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    const orders = await pb.collection('orders').getList(1, 1, {
      filter: `nomor_pesanan = "${orderId}"`,
      $autoCancel: false,
    });

    if (orders.items.length === 0) {
      return res.status(404).json({ success: false, error: 'Order tidak ditemukan' });
    }

    const o = orders.items[0];
    res.json({
      success: true,
      order: {
        id: o.id,
        nomor_pesanan: o.nomor_pesanan,
        nama_penerima: o.nama_penerima || '',
        alamat_pengiriman: o.alamat_pengiriman || '',
        nomor_telepon_penerima: o.nomor_telepon_penerima || '',
        total_harga: o.total_harga || 0,
        status_pembayaran: o.status_pembayaran || '',
        status_pesanan: o.status_pesanan || '',
        items: o.items || '[]',
        created: o.created,
      }
    });
  } catch (error) {
    logger.error('Get order error:', error.message);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ─── Helper: Update status order ─────────────────────────────────────────────
async function updateOrderStatus(nomorPesanan, statusPembayaran, statusPesanan) {
  try {
    const orders = await pb.collection('orders').getList(1, 1, {
      filter: `nomor_pesanan = "${nomorPesanan}"`,
      $autoCancel: false,
    });
    if (orders.items.length > 0) {
      const updateData = {};
      if (statusPembayaran) updateData.status_pembayaran = statusPembayaran;
      if (statusPesanan) updateData.status_pesanan = statusPesanan;
      await pb.collection('orders').update(orders.items[0].id, updateData, { $autoCancel: false });
      logger.info(`Order ${nomorPesanan} updated → pembayaran: ${statusPembayaran}, pesanan: ${statusPesanan}`);
    } else {
      logger.warn(`Order tidak ditemukan: ${nomorPesanan}`);
    }
  } catch (err) {
    logger.error(`Gagal update order ${nomorPesanan}:`, err.message);
  }
}

export default router;
