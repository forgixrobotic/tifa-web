// Map activation: push the map to the robot and only mark it active once the robot confirms.
//
// Flow: MAP_DATA (zip) → MAP_SELECTED → wait for robot ACK in h_ws_traffic → update m_device.active_map_id.
// Robot ACKs are addressed to the robot's own ui_id (tablet), not to this web's WS session,
// so we read them from h_ws_traffic, which tifa-be fills from Kafka (robot.command.ack / ws.misc.robot).

import { randomUUID } from 'crypto';
import { query } from '@/lib/dbClient';
import { getWsUiId, type MapDataCommandPayload, type MapSelectedCommandPayload } from '@/lib/wsClient';
import { buildMapDataBase64 } from '@/lib/api/mapDataBuilder';
import {
    setActiveMap,
    sendMapDataCommand,
    sendMapSelectedCommand,
    logMapDataToCommandLog,
    logMapSelectedToCommandLog,
} from '@/lib/api/robotControl';
import type { ApiResult } from '@/lib/types/database';

const ACK_TIMEOUT_MS = 20000;
const ACK_POLL_MS = 700;

// Error codes the robot sends from handleMapData / handleMapSelected
const MAP_ERROR_CODES = ['MAP_FILE_MISSING', 'MAP_ERROR', 'MAP_DATA_ERROR', 'MAP_FORMAT_ERROR', 'SYSTEM_ERROR'];

type TrafficRow = { h_ws_traffic_id: string; code: string; payload: { data?: Record<string, unknown> } | null };

export type MapActivationResult = { status: 'RESTARTING' };

/**
 * Reject navigation when the goals belong to a map the robot is not running.
 * Returns an error message, or null when mapId is the device's active map.
 */
export async function checkActiveMap(deviceId: number, robotId: string, mapId: number): Promise<string | null> {
    const rows = await query<{ active_map_id: number | string | null }>(
        `SELECT active_map_id FROM m_device WHERE device_id = $1 OR device_code = $2`,
        [deviceId, robotId]
    );
    const active = rows.map(r => r.active_map_id).find(v => v !== null && v !== undefined);
    if (active === undefined || active === null) {
        return 'Belum ada map aktif untuk robot ini. Aktifkan map terlebih dahulu.';
    }
    if (Number(active) !== Number(mapId)) {
        return `Map yang dipilih (id ${mapId}) bukan map aktif robot (id ${active}). Aktifkan map ini dulu sebelum mengirim robot.`;
    }
    return null;
}

/**
 * Send the map to the robot, wait for its confirmation, then persist it as active.
 * The DB is only updated when the robot reports RESTARTING (map files valid, reload started).
 */
export async function activateMapOnRobot(
    deviceId: number,
    mapId: number,
    robotId: string
): Promise<ApiResult<MapActivationResult>> {
    const mapRows = await query<{ map_id: number }>(`SELECT map_id FROM m_map WHERE map_id = $1`, [mapId]);
    if (mapRows.length === 0) {
        return { data: null, error: `Map dengan id ${mapId} tidak ditemukan` };
    }

    const robotRows = await query<{ device_id: number }>(
        `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`,
        [robotId]
    );
    const robotDeviceId = robotRows[0]?.device_id;
    if (!robotDeviceId) {
        return { data: null, error: `Robot ${robotId} tidak terdaftar di m_device` };
    }

    const base64Zip = await buildMapDataBase64(mapId);
    if (!base64Zip) {
        return { data: null, error: 'File map (pgm/yaml) tidak ditemukan di server untuk map ini. Upload ulang map sebelum mengaktifkan.' };
    }

    // Anything the robot sends after this id is a reply to this activation
    const lastRows = await query<{ last_id: string | null }>(
        `SELECT MAX(h_ws_traffic_id) AS last_id FROM h_ws_traffic`
    );
    const sinceId = lastRows[0]?.last_id ?? '0';

    const uiId = getWsUiId();
    const now = new Date().toISOString();

    // 1. MAP_DATA first so the robot has the files when MAP_SELECTED arrives
    const mapDataPayload: MapDataCommandPayload = {
        code: 'MAP_DATA',
        data: { robot_id: robotId, ui_id: uiId, map_id: mapId, format: 'zip', encoding: 'base64', payload: base64Zip },
        origin: 'UI',
        origin_id: uiId,
        timestamp: now,
        message_id: randomUUID(),
    };
    const dataRes = await sendMapDataCommand(mapDataPayload);
    await logMapDataToCommandLog(mapDataPayload, dataRes.data?.ws ?? false, dataRes.data?.ws_error ?? undefined);
    if (!dataRes.data?.ws) {
        return { data: null, error: `Gagal mengirim map ke robot: ${dataRes.data?.ws_error ?? dataRes.error ?? 'WebSocket tidak terhubung'}` };
    }

    // 2. MAP_SELECTED
    const selectedPayload: MapSelectedCommandPayload = {
        code: 'MAP_SELECTED',
        data: { robot_id: robotId, ui_id: uiId, map_id: mapId, timestamp: now },
        origin: 'UI',
        origin_id: uiId,
        timestamp: now,
        message_id: randomUUID(),
    };
    const selRes = await sendMapSelectedCommand(selectedPayload);
    await logMapSelectedToCommandLog(selectedPayload, selRes.data?.ws ?? false, selRes.data?.ws_error ?? undefined);
    if (!selRes.data?.ws) {
        return { data: null, error: `Gagal mengirim MAP_SELECTED: ${selRes.data?.ws_error ?? selRes.error ?? 'WebSocket tidak terhubung'}` };
    }

    // 3. Wait for the robot's verdict
    const verdict = await waitForMapSelectedAck(robotDeviceId, sinceId);
    if (verdict.error) {
        console.warn(`[mapActivation] map_id=${mapId} robot=${robotId}: ${verdict.error}`);
        return { data: null, error: verdict.error };
    }

    // 4. Robot accepted the map → persist
    const saved = await setActiveMap(deviceId, mapId);
    if (saved.error) {
        return { data: null, error: `Robot sudah memuat map, tapi gagal menyimpan ke database: ${saved.error}` };
    }
    console.log(`[mapActivation] ✅ map_id=${mapId} active on ${robotId} (robot RESTARTING)`);
    return { data: { status: 'RESTARTING' }, error: null };
}

async function waitForMapSelectedAck(robotDeviceId: number, sinceId: string): Promise<{ error: string | null }> {
    const deadline = Date.now() + ACK_TIMEOUT_MS;
    let sawPending = false;

    while (Date.now() < deadline) {
        const rows = await query<TrafficRow>(
            `SELECT h_ws_traffic_id, code, payload FROM h_ws_traffic
             WHERE h_ws_traffic_id > $1 AND device_id = $2 AND code IN ('ACK', 'ERROR')
             ORDER BY h_ws_traffic_id ASC`,
            [sinceId, robotDeviceId]
        );

        for (const row of rows) {
            const data = row.payload?.data ?? {};
            if (row.code === 'ACK' && data.command_id === 'MAP_SELECTED') {
                if (data.status === 'RESTARTING') return { error: null };
                if (data.status === 'PENDING_MAP_DATA') sawPending = true;
            }
            if (row.code === 'ERROR' && MAP_ERROR_CODES.includes(String(data.error_code))) {
                return { error: `Robot menolak map: ${data.error_message ?? data.error_code}` };
            }
        }

        await new Promise(r => setTimeout(r, ACK_POLL_MS));
    }

    return {
        error: sawPending
            ? 'Robot menerima perintah tapi file map tidak sampai/valid (PENDING_MAP_DATA). Map tidak diaktifkan.'
            : 'Robot tidak mengonfirmasi pergantian map dalam 20 detik. Pastikan robot online. Map tidak diaktifkan.',
    };
}

/**
 * ACK MAPPING_SAVE terakhir (≤10 menit) dari h_ws_traffic.
 * Robot mengirim ACK ini ke ui_id tablet bawaannya, bukan ke web peminta, jadi web
 * tidak selalu menerimanya lewat socket; tifa-be tetap mencatatnya dari robot.command.ack.
 */
export async function getLatestMappingSaveAckFromDb(): Promise<{ status: 'SAVED' | 'UPLOAD_FAILED'; at: number } | null> {
    const rows = await query<{ status: string; at: string }>(
        `SELECT payload->'data'->>'status' AS status,
                (EXTRACT(EPOCH FROM recorded_at) * 1000)::bigint AS at
           FROM h_ws_traffic
          WHERE code = 'ACK'
            AND payload->'data'->>'command_id' = 'MAPPING_SAVE'
            AND payload->'data'->>'status' IN ('SAVED', 'UPLOAD_FAILED')
            AND recorded_at > NOW() - INTERVAL '10 minutes'
          ORDER BY h_ws_traffic_id DESC
          LIMIT 1`
    );
    const row = rows[0];
    if (!row) return null;
    return { status: row.status as 'SAVED' | 'UPLOAD_FAILED', at: Number(row.at) };
}
