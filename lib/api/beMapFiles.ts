/**
 * Fallback untuk instance web yang tidak punya file peta di disk (mis. dev lokal):
 * unduh ZIP peta dari tifa-be (GET /api/maps/{id}/download/zip), ekstrak di memori,
 * dan cache sebentar. ZIP berisi map.pgm + map.yaml.
 *
 * Pembaca ZIP minimal (central directory + zlib.inflateRawSync), cukup untuk ZIP tifa-be
 * (entry stored/deflate, tanpa ZIP64/enkripsi) — tidak perlu dependency baru.
 */
import { inflateRawSync } from 'zlib';

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<number, { at: number; files: Map<string, Buffer> }>();

export function readZipEntries(zip: Buffer): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    // End of central directory: signature 0x06054b50, dicari dari belakang (maks comment 64 KB)
    let eocd = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
        if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP tidak valid (EOCD tidak ditemukan)');

    const count = zip.readUInt16LE(eocd + 10);
    let p = zip.readUInt32LE(eocd + 16);
    for (let n = 0; n < count; n++) {
        if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP tidak valid (central directory)');
        const method = zip.readUInt16LE(p + 10);
        const compSize = zip.readUInt32LE(p + 20);
        const nameLen = zip.readUInt16LE(p + 28);
        const extraLen = zip.readUInt16LE(p + 30);
        const commentLen = zip.readUInt16LE(p + 32);
        const localOffset = zip.readUInt32LE(p + 42);
        const name = zip.toString('utf8', p + 46, p + 46 + nameLen);
        p += 46 + nameLen + extraLen + commentLen;

        if (name.endsWith('/')) continue;
        const lNameLen = zip.readUInt16LE(localOffset + 26);
        const lExtraLen = zip.readUInt16LE(localOffset + 28);
        const start = localOffset + 30 + lNameLen + lExtraLen;
        const data = zip.subarray(start, start + compSize);
        if (method === 0) out.set(name, Buffer.from(data));
        else if (method === 8) out.set(name, inflateRawSync(data));
        // metode lain tidak dipakai tifa-be → dilewati
    }
    return out;
}

async function loadMapFiles(mapId: number): Promise<Map<string, Buffer> | null> {
    const hit = cache.get(mapId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.files;

    const beUrl = process.env.TIFA_BE_URL || 'http://localhost:8080';
    try {
        const { getBeJwtToken } = await import('@/lib/wsClient');
        const token = await getBeJwtToken();
        const res = await fetch(`${beUrl}/api/maps/${mapId}/download/zip`, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
            console.warn(`[beMapFiles] tifa-be ZIP map_id=${mapId} → ${res.status}`);
            return null;
        }
        const files = readZipEntries(Buffer.from(await res.arrayBuffer()));
        cache.set(mapId, { at: Date.now(), files });
        return files;
    } catch (err) {
        console.warn(`[beMapFiles] gagal ambil ZIP map_id=${mapId}:`, (err as Error).message);
        return null;
    }
}

/**
 * Ambil satu file peta (berdasarkan ekstensi, mis. 'pgm' / 'yaml') dari ZIP tifa-be.
 */
export async function getMapFileFromBe(mapId: number, fileType: string): Promise<{ buffer: Buffer; fileName: string } | null> {
    const files = await loadMapFiles(mapId);
    if (!files) return null;
    const ext = `.${fileType.toLowerCase()}`;
    for (const [name, buffer] of files) {
        const base = name.split('/').pop() || name;
        if (base.toLowerCase().endsWith(ext)) return { buffer, fileName: base };
    }
    return null;
}
