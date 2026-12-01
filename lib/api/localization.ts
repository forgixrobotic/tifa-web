/**
 * Lokalisasi robot (server-side): pose HOME dari DB dan guard "robot harus SIAP" sebelum navigasi.
 * Status lokalisasi berasal dari robot (code LOCALIZATION), disimpan di memori oleh wsClient.
 */
import { query } from '@/lib/dbClient';
import { getLocalization, requestLocalizationStatus } from '@/lib/wsClient';

export type HomePose = { x: number; y: number; yaw: number; found: boolean; goalName?: string };

/**
 * HOME = goal bertipe HOME di map aktif device. Fallback (0,0,0) = titik awal mapping.
 */
export async function getHomePoseForDevice(deviceId: number): Promise<HomePose> {
    const rows = await query<{ x: number; y: number; yaw: number | null; goal_name: string | null }>(
        `SELECT g.x, g.y, g.yaw, g.goal_name
           FROM m_device d
           JOIN m_goal g ON g.map_id = d.active_map_id AND g.goal_type = 'HOME'
          WHERE d.device_id = $1
          ORDER BY g.goal_id ASC
          LIMIT 1`,
        [deviceId]
    );
    const home = rows[0];
    if (!home || home.x === null || home.y === null) return { x: 0, y: 0, yaw: 0, found: false };
    return {
        x: Number(home.x),
        y: Number(home.y),
        yaw: Number(home.yaw ?? 0),
        found: true,
        goalName: home.goal_name ?? undefined,
    };
}

const FRESH_MS = 10_000;

/**
 * Null bila robot boleh dinavigasi, atau pesan error (409) bila belum.
 *
 * Ditegakkan hanya bila robot MENDUKUNG lokalisasi (pernah/sedang membalas status).
 * Robot dengan firmware lama tidak pernah membalas → navigasi tidak diblokir (warning di log).
 */
export async function checkLocalized(robotId: string): Promise<string | null> {
    let entry = getLocalization(robotId);
    if (!entry || Date.now() - entry.status.receivedAt > FRESH_MS) {
        entry = (await requestLocalizationStatus(robotId)) ?? entry;
    }
    if (!entry) {
        console.warn(`[localization] ${robotId} tidak membalas LOCALIZE_STATUS — guard dilewati`);
        return null;
    }
    const s = entry.status;
    if (s.estop) return 'Emergency stop aktif. Tekan Reset E-STOP lalu jalankan Auto-Lokalisasi.';
    if (s.state === 'KALIBRASI') return 'Robot sedang kalibrasi posisi. Tunggu sampai selesai.';
    if (s.state !== 'SIAP') {
        return 'Posisi robot belum terkalibrasi. Jalankan Auto-Lokalisasi dulu.';
    }
    return null;
}
