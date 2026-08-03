# Deploy vityuu ke company-web-server (dev.vityuu.id)

Lanjutan dari PDF "Panduan Deploy Website ke GCP", mulai dari Langkah 3.
Pakai Docker (bukan PM2/Nginx native langsung) karena project ini 3 service: web, api, pocketbase.

## 0. Yang beda dari PDF asli
- Langkah 1, 2 (VM, firewall, static IP, install Nginx+UFW) tetap sama persis, ikuti PDF.
- Langkah 3 (ambil source code) diganti: upload folder ini, bukan `git clone` biasa (lihat di bawah).
- Langkah 4 (Nginx config) pakai file `deploy/nginx-dev.vityuu.id.conf` di folder ini, bukan contoh Jalur A/B/C di PDF.
- Langkah 5 (domain/DNS) dan Langkah 6 (Certbot) di PDF tetap sama persis.

## 1. Install Docker di VM (ganti bagian "Node.js via NVM" di PDF Jalur B)
SSH ke `company-web-server`, lalu:
```bash
sudo apt update
sudo apt install -y ca-certificates curl gnupg
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker $USER
newgrp docker
docker --version
docker compose version
```

## 2. Upload project ke server
Karena `.git` sengaja kita buang (history lama isinya secret), paling simpel upload langsung folder ini via `scp` dari komputermu (bukan clone dari GitHub):
```bash
# dijalankan dari LAPTOP kamu, bukan dari SSH server
zip -r vityuu-deploy.zip vityuu -x "*/node_modules/*"
scp vityuu-deploy.zip USERNAME@EXTERNAL_IP:~/
```
Lalu di server:
```bash
sudo mkdir -p /var/www
sudo chown -R $USER:$USER /var/www
cd ~ && unzip vityuu-deploy.zip -d /var/www/
cd /var/www/vityuu
ls -la
```

Kalau nanti mau pakai git lagi untuk update-update berikutnya: `git init` folder ini SEBAGAI REPO BARU
(jangan push .git lama yang ada secretnya), lalu push ke GitHub baru dengan `.gitignore` yang sudah disiapkan.

## 3. Build & jalankan semua container
```bash
cd /var/www/vityuu
docker compose build
docker compose up -d
docker compose ps
```
Tunggu ~1 menit, PocketBase perlu waktu untuk siap sebelum API berhasil auth ke sana.

Cek semua sehat:
```bash
curl -I http://127.0.0.1:8080          # web
curl http://127.0.0.1:3001/health      # api -> harus {"status":"ok"}
curl http://127.0.0.1:8090/api/health  # pocketbase
```

## 4. Pasang Nginx di HOST sebagai gerbang publik
```bash
sudo cp /var/www/vityuu/deploy/nginx-dev.vityuu.id.conf /etc/nginx/sites-available/vityuu
sudo ln -s /etc/nginx/sites-available/vityuu /etc/nginx/sites-enabled/vityuu
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

## 5. Arahkan DNS
Di DNS provider domain `vityuu.id`, buat:
```
Type: A
Name: dev
Value: EXTERNAL_STATIC_IP_VM
```
Cek propagasi: `dig +short dev.vityuu.id` harus sama dengan IP VM.

## 6. Pasang HTTPS (Certbot) — sama persis seperti PDF Langkah 5
```bash
sudo certbot --nginx -d dev.vityuu.id
sudo certbot renew --dry-run
```

## 7. Update kode di kemudian hari
```bash
cd /var/www/vityuu
# upload ulang perubahan (scp) atau git pull kalau sudah pakai repo baru
docker compose build
docker compose up -d
```

## Troubleshooting cepat
| Gejala | Cek |
|---|---|
| Web blank / 502 | `docker compose logs web` |
| Login/checkout gagal | `docker compose logs api` — cek koneksi ke pocketbase |
| PocketBase error auth | pastikan `PB_SUPERUSER_EMAIL`/`PASSWORD` di `apps/api/.env` sama dengan akun admin PocketBase |
| Payment redirect ke localhost | pastikan `FRONTEND_URL` di `apps/api/.env` = `https://dev.vityuu.id` (sudah aku set) |
| 404 di `/pb/...` dari browser | cek `location /pb/` di Nginx host, dan `VITE_POCKETBASE_URL` saat build web |

## Catatan keamanan (untuk ditindaklanjuti, tidak menghalangi deploy sekarang)
- `PB_SUPERUSER_PASSWORD` masih `admin123456` (lemah) — sesuai arahan, dibiarkan dulu untuk dev, tapi jangan dipakai untuk data production nyata.
- `apps/pocketbase/pb_data` adalah database asli (bukan secret), jangan dihapus — sudah ikut ter-upload.
- Jangan commit `.env` atau `pb_data` ke Git lagi — `.gitignore` di sini sudah menghalangi `.env`, tapi `pb_data` sebaiknya di-backup manual (`docker compose exec pocketbase tar czf - pb_data`) bukan lewat git.
