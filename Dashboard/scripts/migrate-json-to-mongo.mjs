import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initStorage, migrateLocalJsonToMongo, closeStorage, getStorageMode } from '../server/storage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  const envText = await fs.readFile(path.join(root, '.env'), 'utf8').catch(() => '');
  for (const line of envText.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || Object.hasOwn(process.env, match[1])) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
  if (!process.env.MONGODB_URI) throw new Error('Isi MONGODB_URI pada file .env terlebih dahulu.');
  await initStorage({ rootDir: root });
  const summary = await migrateLocalJsonToMongo();
  console.log('Migrasi JSON lokal → MongoDB selesai (dokumen baru; data yang sudah ada tidak ditimpa):');
  for (const [collection, count] of Object.entries(summary)) console.log(`  ${collection.padEnd(10)} ${count} dokumen baru`);
} catch (error) {
  console.error('Migrasi gagal:', error.message);
  process.exitCode = 1;
} finally {
  await closeStorage().catch(() => {});
}
