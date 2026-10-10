import { createHash } from 'node:crypto';
const key = process.argv[2];
if (!key) { console.error('Usage: node scripts/hash-device-key.mjs YOUR_DEVICE_KEY'); process.exit(1); }
console.log(createHash('sha256').update(key).digest('hex'));
