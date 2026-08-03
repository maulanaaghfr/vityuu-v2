/// <reference path="../pb_data/types.d.ts" />
migrate((app) => {
  const collection = app.findCollectionByNameOrId("blog");
  const field = collection.fields.getByName("konten");
  field.max = 100000;
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("blog");
  const field = collection.fields.getByName("konten");
  field.max = 5000;
  app.save(collection);
});
