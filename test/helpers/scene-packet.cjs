'use strict';

function scenePacket(schema, records) {
  const metadata = new Uint32Array(records.length * schema.metadataStride);
  const values = new Float32Array(records.length * schema.valueStride);
  records.forEach((record, index) => {
    metadata.set(record.metadata, index * schema.metadataStride);
    values.set(record.values, index * schema.valueStride);
  });
  return { metadata, values };
}

module.exports = { scenePacket };
