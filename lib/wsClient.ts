// WebSocket Client Manager for Robot Communication
// Manages WS connection to robot, handles message encoding/decoding
// As per supervisor's guidance: payload is encoded before sending, decoded in backend before forwarding to WS
//
// NOTE: This uses dynamic import for 'ws' package. If 'ws' is not installed,
// the WS connection will gracefully fail and commands will still be queued in the database.
// Install with: npm install ws @types/ws

// ============================================
// PAYLOAD ENCODING / DECODING (Base64 masking)
// ============================================

/**
 * Encode payload to Base64 for safe transport from frontend
 */
export function encodePayload(payload: object): string {
    return Buffer.from(JSON.stringify(payload)).toString('base64');
}

/**
 * Decode Base64 payload received from frontend
 */
export function decodePayload<T = Record<string, unknown>>(encoded: string): T {
    const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
    return JSON.parse(decoded) as T;
}

// ============================================
// WEBSOCKET COMMAND TYPES (matching database h_command_log.command_payload)
// ============================================

export type TrayTask = {
    dest: { x: number; y: number; yaw: number };
    tray: number;
    goal_id: number;
};

export type RobotNavCommandPayload = {
    code: 'OP';
    data: {
        type: 'OP';
        map_id: string;
        robot_id: string;       // e.g. "TFRB1"
        home_base: { x: number; y: number; yaw: number };
        tray_tasks: TrayTask[];
        reqested_by: number;    // spelled as in DB schema
    };
    origin: 'UI';
    origin_id: string;          // e.g. "TFWB1"
    timestamp: string;          // ISO 8601
    message_id: string;         // UUID
};

export type RobotMoveCommandPayload = {
    code: 'MOVE';
    data: {
        dest: { x: number; y: number; yaw: number };
        type: 'HOMEBASE' | 'CHARGING';
        robot_id: string;
        sequence: number;
        home_base: { x: number; y: number; yaw: number };
    };
    origin: 'UI';
    origin_id: string;
    timestamp: string;
    message_id: string;
};

export type MapSelectedCommandPayload = {
    code: 'MAP_SELECTED';
    data: {
        robot_id: string;
        ui_id: string;       // Sender: TFWB1 (Web Dashboard)
        map_id: number;
        timestamp: string;
    };
    origin: 'UI';
    origin_id: string;
    timestamp: string;
    message_id: string;
};

export type MapDataCommandPayload = {
    code: 'MAP_DATA';
    data: {
        robot_id: string;
        ui_id: string;       // Sender: TFWB1 (Web Dashboard)
        map_id: number;
        format: string;
        encoding: string;
        payload: string;
    };
    origin: 'UI';
    origin_id: string;
    timestamp: string;
    message_id: string;
};

export type RobotCommandPayload = RobotNavCommandPayload | RobotMoveCommandPayload | TeleopCommandPayload | TeleopDoneCommandPayload | MapSelectedCommandPayload | MapDataCommandPayload;

export type TeleopCommandPayload = {
    code: 'TELEOP';
    data: {
        robot_id: string;
        ui_id?: string;
        linear: { x: number; y: number; z: number };
        angular: { x: number; y: number; z: number };
        speed: string;
    };
};

export type MappingCommandPayload = {
    code: 'MAPPING_START' | 'MAPPING_SAVE' | 'MAPPING_STOP' | 'MAPPING_FLAG';
    data: {
        robot_id: string;
        ui_id?: string;
        status: boolean;
        is_auto: boolean;
        timestamp?: string; // used by MAPPING_START
        map_name?: string;  // used by MAPPING_SAVE
        category?: string;  // used by MAPPING_SAVE
        category_type?: string; // used by MAPPING_SAVE
        goal_name?: string; // used by MAPPING_FLAG
    };
};

export type TeleopDoneCommandPayload = {
    code: 'TELEOP_DONE';
    data: {
        robot_id: string;
        ui_id?: string;
        status: string;
    };
};

export type MappingDoneEventPayload = {
    code: 'MAPPING_DONE';
    data: {
        robot_id: string;
        ui_id?: string;
        coverage: number;
        frontier_ratio: number;
        method: string;
        is_auto: boolean;
    };
};

export type TalkCommandPayload = {
    code: 'CONTROL';
    data: {
        type: 'control';
        ui_id?: string;      // Sender: TFWB1 (Web Dashboard)
        action: 'TALK_ON' | 'TALK_OFF';
        robot_id: string;   // Target: SERVERAI001 (AI Server) or TABLET001
    };
    origin: 'UI';
    origin_id: string;      // Sender: TFWB1
};

import type { WebSocket as WSClass } from 'ws';
import { randomUUID } from 'crypto';
import { query } from '@/lib/dbClient';
import { getSettings, saveSettings } from '@/lib/settings';

// ============================================
// WEBSOCKET CLIENT (lazy initialization)
// ============================================

// Settings will be loaded dynamically inside connectWs/waitForConnection
// Static fallback is only for type safety if needed, but getWsUiId now fetches real settings
// Last MAPPING_SAVE ACK from robot, { status: 'SAVED' | 'UPLOAD_FAILED', at: <ms epoch> }.
// Used by /api/robot-control?action=save-ack so the frontend can wait for robot ACK
// before sending MAPPING_STOP (see TeleopDpad handleSaveMapping/handleDone).

// SCAN terakhir per robot (titik laser di frame map + skor kecocokan laser vs peta).
// Robot hanya mengirim SCAN selama lease SCAN_STREAM aktif (lihat sendScanStream).
export type RobotScan = {
    robot_id: string;
    x: number;
    y: number;
    yaw: number;
    score: number | null;      // % titik laser yang menempel di dinding peta; null = titik valid terlalu sedikit
    valid: number;
    hits: number;
    tolerance_m?: number;
    pts: [number, number][];   // meter, frame map
    cov?: [number, number, number]; // kovarians AMCL x, y, yaw
    t: number;                 // waktu robot (ms epoch)
    receivedAt: number;        // waktu diterima server web (ms epoch)
};

// Server-side JWT token storage (client sends it via Authorization header on turn-on)
// wsClient.ts runs on the server (Node.js), not browser — sessionStorage is unavailable.
// Also persisted to settings.json so it survives Next.js hot-reload.

// Semua state koneksi disimpan di SATU objek pada globalThis. `next dev` bisa memuat modul ini
// lebih dari sekali (hot reload, bundle route terpisah); dengan `let` per salinan, tiap salinan
// membuka socket sendiri dengan ui_id yang sama → WS gateway menolak DUPLICATE_UI_ID.
type WsSharedState = {
    wsInstance: WSClass | null;
    isConnecting: boolean;
    isSessionActive: boolean;          // SI handshake selesai
    duplicateRetryCount: number;       // percobaan ulang DUPLICATE_UI_ID
    reconnectTimer: ReturnType<typeof setTimeout> | null;
    isListening: boolean;              // status voice listening robot
    // MAPPING_SAVE ACK terakhir dari robot ({ status, at: ms epoch }); dipakai
    // /api/robot-control?action=save-ack sebelum frontend mengirim MAPPING_STOP.
    mappingSaveAck: { status: 'SAVED' | 'UPLOAD_FAILED'; at: number } | null;
    latestScans: Map<string, RobotScan>;
    WebSocketClass: typeof WSClass | null;
    wsModuleLoaded: boolean;
    serverJwtToken: string | null;
    // Status lokalisasi per robot (+ riwayat langkah proses terakhir). Opsional: state lama
    // di globalThis (sebelum field ini ada) tetap valid, diisi saat pertama dipakai.
    localization?: Map<string, RobotLocalizationEntry>;
};

// Status lokalisasi dari robot (code LOCALIZATION, dikirim localization_monitor_node)
export type RobotLocalization = {
    robot_id: string;
    state: 'BELUM_KALIBRASI' | 'KALIBRASI' | 'SIAP' | 'GAGAL' | string;
    step?: number;
    step_label?: string;
    step_status?: 'running' | 'done' | 'skipped' | 'failed' | string;
    attempt?: number;
    score?: number | null;
    message?: string;
    estop?: boolean;
    busy?: boolean;
    run_id?: number;
    kind?: string;          // AUTO | SET_POSE | BOOT
    ready_score?: number;
    t?: number;
    receivedAt: number;
};
export type RobotLocalizationEntry = { status: RobotLocalization; events: RobotLocalization[] };
const G = globalThis as unknown as { __tifaWsState?: WsSharedState };
const S: WsSharedState = G.__tifaWsState ?? (G.__tifaWsState = {
    wsInstance: null,
    isConnecting: false,
    isSessionActive: false,
    duplicateRetryCount: 0,
    reconnectTimer: null,
    isListening: false,
    mappingSaveAck: null,
    latestScans: new Map<string, RobotScan>(),
    WebSocketClass: null,
    wsModuleLoaded: false,
    serverJwtToken: null,
});

/**
 * Auto-fetch JWT token from tifa-be when not provided.
 * Used as fallback when tifa-be was unreachable during login.
 */
async function fetchJwtToken(): Promise<string | null> {
    const settings = getSettings();
    const beUrl = process.env.TIFA_BE_URL || 'https://tifa-be.forgixrobotic.com';

    // Use robot credentials from env or defaults
    const username = process.env.ROBOT_USERNAME || 'robot';
    const password = process.env.ROBOT_PASSWORD || 'robot123';

    try {
        const res = await fetch(`${beUrl}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
            signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
            const data = await res.json();
            if (data.token) {
                console.log('[WS Robot] ✅ JWT token auto-fetched from tifa-be');
                return data.token;
            }
        }
        console.warn(`[WS Robot] ⚠️ tifa-be login returned ${res.status}`);
        return null;
    } catch (err) {
        console.warn('[WS Robot] ⚠️ tifa-be unreachable for auto-fetch:', (err as Error)?.message);
        return null;
    }
}

/**
 * JWT for server-side calls to tifa-be (e.g. map ZIP download).
 * Reuses the WS session token when present, otherwise logs in with robot credentials.
 */
export async function getBeJwtToken(): Promise<string | null> {
    return S.serverJwtToken ?? getSettings().jwtToken ?? await fetchJwtToken();
}

async function loadWebSocketModule() {
    if (S.wsModuleLoaded) return S.WebSocketClass;
    try {
        const wsModule = await import('ws');
        S.WebSocketClass = wsModule.default || wsModule;
        S.wsModuleLoaded = true;

        console.log('[WS Robot] WebSocket module loaded successfully');
        return S.WebSocketClass;
    } catch {
        S.wsModuleLoaded = true; // prevent retry

        console.warn('[WS Robot] ws package not installed. Run: npm install ws @types/ws');

        console.warn('[WS Robot] Commands will be queued in database only (no real-time delivery to robot)');
        return null;
    }
}

/**
 * Send SI (Session Identify) command to establish a UI session.
 * Required by the robot WS server before any OP/TELEOP commands are accepted.
 */
function sendSessionIdentify() {
    if (!S.wsInstance || S.wsInstance.readyState !== 1) return;

    const settings = getSettings();
    const uiId = settings.uiId;
    // Try in-memory first, then settings.json (persists across hot-reload)
    const token = S.serverJwtToken || settings.jwtToken;

    // instance_id stabil per instalasi: koneksi ulang dari web yang sama menggantikan sesi
    // lamanya di gateway, bukan ditolak DUPLICATE_UI_ID. Web lain dengan ui_id sama tetap ditolak.
    let instanceId = settings.wsInstanceId;
    if (!instanceId) {
        instanceId = randomUUID();
        saveSettings({ wsInstanceId: instanceId });
    }

    const siPayload = {
        code: 'SI',
        data: {
            type: 'UI',
            ui_id: uiId,
            token: token || undefined,
            instance_id: instanceId,
        },
    };

    try {
        S.wsInstance.send(JSON.stringify(siPayload));

        console.log(`[WS Robot] 📤 SI (Session Identify) sent: ui_id=${uiId}${token ? ' (with JWT Token)' : ''}`);
    } catch (err) {

        console.error('[WS Robot] Failed to send SI:', err);
    }
}

/**
 * Cleanly close the old WebSocket connection before reconnecting.
 * This prevents DUPLICATE_UI_ID errors on the server.
 */
function cleanupOldConnection() {
    if (S.wsInstance) {
        try {
            S.wsInstance.removeAllListeners();
            if (S.wsInstance.readyState === 0 || S.wsInstance.readyState === 1) {
                S.wsInstance.close();
            }
        } catch {
            // ignore close errors on old instance
        }
        S.wsInstance = null;
    }
    S.isSessionActive = false;
}

async function connectWs() {
    if (S.isConnecting) return;
    S.isConnecting = true;

    const WS = await loadWebSocketModule();
    if (!WS) {
        S.isConnecting = false;
        return;
    }

    const settings = getSettings();

    // Clean up any existing connection first
    cleanupOldConnection();

    try {
        S.wsInstance = new WS(settings.wsUrl, {
            rejectUnauthorized: false,
            family: 4,
            handshakeTimeout: 8000,
        });

        S.wsInstance.on('open', () => {
            S.isConnecting = false;

            console.log(`[WS Robot] ✅ Connected to ${settings.wsUrl}`);
            if (S.reconnectTimer) {
                clearTimeout(S.reconnectTimer);
                S.reconnectTimer = null;
            }

            // Immediately send SI to establish session
            S.isSessionActive = false;
            sendSessionIdentify();
        });

        S.wsInstance.on('close', (code: number, reason: Buffer) => {
            S.isConnecting = false;
            S.isSessionActive = false;

            console.log(`[WS Robot] Connection closed (code=${code}, reason=${reason?.toString() || 'none'}), scheduling reconnect...`);
            scheduleReconnect();
        });

        S.wsInstance.on('error', (err: Error) => {
            S.isConnecting = false;

            console.error('[WS Robot] Connection error:', err.message || err);
        });

        S.wsInstance.on('message', async (data: Buffer) => {
            const msgStr = data.toString();

            // SCAN datang ±1x/detik dengan ratusan titik — jangan banjiri log
            if (!msgStr.startsWith('{"code":"SCAN"')) {
                console.log('[WS Robot] Message received:', msgStr);
            }

            try {
                const msg = JSON.parse(msgStr);

                // ACK_SOFT = SI was accepted, session established
                if (msg.code === 'ACK_SOFT') {
                    S.isSessionActive = true;
                    S.duplicateRetryCount = 0; // reset on success

                    console.log(`[WS Robot] ✅ Session established as ${settings.uiId}! (${msg.data?.message ?? 'OK'})`);
                }
                // DUPLICATE_UI_ID = old session still lingering on server after restart
                // Use progressive delay: 3s → 5s → 10s to wait for old session to expire
                else if (msg.code === 'ERROR' && msg.data?.error === 'DUPLICATE_UI_ID') {
                    S.isSessionActive = false;
                    S.duplicateRetryCount++;
                    const delays = [3000, 5000, 10000];
                    const delay = delays[Math.min(S.duplicateRetryCount - 1, delays.length - 1)];

                    console.log(`[WS Robot] ⚠️ Duplicate UI ID (${settings.uiId}), old session still active. Retry #${S.duplicateRetryCount} in ${delay / 1000}s...`);
                    // Close current connection and retry after delay
                    cleanupOldConnection();
                    setTimeout(() => void connectWs(), delay);
                }
                // Session expired mid-use
                else if (msg.code === 'ERROR' && msg.data?.message?.includes('Send SI first')) {
                    S.isSessionActive = false;

                    console.log('[WS Robot] ⚠️ Session expired, re-sending SI...');
                    sendSessionIdentify();
                }
                // Handle MAPPING_DONE event dari Robot
                else if (msg.code === 'MAPPING_DONE') {
                    const eventData = msg.data;

                    console.log(`[WS Robot] 🗺️ Mapping Selesai oleh ${eventData.robot_id}! Coverage: ${(eventData.coverage * 100).toFixed(1)}%, Metode: ${eventData.method}`);

                    try {
                        const deviceRows = await query<{ device_id: number }>(
                            `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`,
                            [eventData.robot_id]
                        );
                        const deviceId = deviceRows[0]?.device_id ?? null;

                        await query(
                            `INSERT INTO h_command_log (device_id, command_code, command_payload, status, status_message, created_at)
                             VALUES ($1, $2, $3, $4, $5, NOW())`,
                            [
                                deviceId,
                                'MAPPING_DONE',
                                JSON.stringify(msg),
                                'RECEIVED',
                                `Mapping Done (Coverage: ${(eventData.coverage * 100).toFixed(1)}%)`
                            ]
                        );

                        // PM Requirement: Log into h_ws_traffic so Notification Bell catches it
                        await query(
                            `INSERT INTO h_ws_traffic (device_id, direction, code, payload, remote_addr, recorded_at)
                             VALUES ($1, 'IN', $2, $3, '127.0.0.1', NOW())`,
                            [deviceId, 'MAPPING_DONE', JSON.stringify(msg)]
                        );
                    } catch (err) {

                        console.error('[WS Robot] Failed to log MAPPING_DONE to database:', err);
                    }
                }
                // Handle Voice Control status update
                else if (msg.type === 'status' && (msg.data?.apps_id === settings.uiId || msg.data?.ui_id === settings.uiId)) {
                    if (typeof msg.data.listening === 'boolean') {
                        S.isListening = msg.data.listening;

                        console.log(`[WS Robot] 🎙️ Voice Control Listening: ${S.isListening}`);
                    }
                }
                // Handle Generic ERROR from Robot
                else if (msg.code === 'ERROR') {

                    console.error('[WS Robot] ❌ Robot Error:', msg);
                    try {
                        let deviceId = null;
                        if (msg.data && msg.data.robot_id) {
                            const deviceRows = await query<{ device_id: number }>(
                                `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`,
                                [msg.data.robot_id]
                            );
                            deviceId = deviceRows[0]?.device_id ?? null;
                        }
                        if (deviceId) {
                            await query(
                                `INSERT INTO h_ws_traffic (device_id, direction, code, payload, remote_addr, recorded_at)
                                 VALUES ($1, 'IN', $2, $3, '127.0.0.1', NOW())`,
                                [deviceId, 'ERROR', JSON.stringify(msg)]
                            );
                        }
                    } catch (err) {

                        console.error('[WS Robot] Failed to log ERROR to database:', err);
                    }
                }
                // Handle STATUS dari Robot — update h_state + progress task queue
                else if (msg.code === 'STATUS') {
                    const robotId = msg.data?.robot_id;
                    const robotStatus = msg.data?.status;
                    if (robotId && robotStatus) {
                        try {
                            const deviceRows = await query<{ device_id: number }>(
                                `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`, [robotId]
                            );
                            const deviceId = deviceRows[0]?.device_id;
                            if (deviceId) {
                                await query(
                                    `INSERT INTO h_state (device_id, robot_mode, robot_activity, recorded_at)
                                     VALUES ($1, $2, $3, NOW())`,
                                    [deviceId, robotStatus, robotStatus]
                                );
                                console.log(`[WS Robot] 🔄 Status update: ${robotId} → ${robotStatus}`);

                                // Jika robot mulai bergerak → update QUEUED → IN_PROGRESS
                                if (robotStatus === 'MOVING') {
                                    await query(
                                        `UPDATE t_goal_queue SET status = 'IN_PROGRESS', started_at = NOW()
                                         WHERE goal_queue_id = (
                                           SELECT goal_queue_id FROM t_goal_queue
                                           WHERE device_id = $1 AND status = 'QUEUED'
                                           ORDER BY created_at DESC LIMIT 1
                                         )`,
                                        [deviceId]
                                    );
                                }
                            }
                        } catch (err) {
                            console.error('[WS Robot] Failed to save STATUS:', err);
                        }
                    }
                }
                // Handle SCAN dari Robot — titik laser + skor lokalisasi. Hanya disimpan di memori
                // (yang terbaru per robot); browser mengambilnya lewat /api/robot-control?action=scan.
                else if (msg.code === 'SCAN') {
                    const robotId = msg.data?.robot_id;
                    if (robotId && Array.isArray(msg.data?.pts)) {
                        S.latestScans.set(robotId, { ...msg.data, receivedAt: Date.now() } as RobotScan);
                    }
                }
                // Handle LOCALIZATION dari Robot — status & progres kalibrasi (disimpan di memori)
                else if (msg.code === 'LOCALIZATION') {
                    if (msg.data?.robot_id) recordLocalization(msg.data);
                }
                // Handle POSITION dari Robot
                else if (msg.code === 'POSITION') {
                    const robotId = msg.data?.robot_id;
                    const { x, y, yaw } = msg.data || {};
                    if (robotId && x !== undefined) {
                        try {
                            const deviceRows = await query<{ device_id: number }>(
                                `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`, [robotId]
                            );
                            const deviceId = deviceRows[0]?.device_id;
                            if (deviceId) {
                                await query(
                                    `INSERT INTO h_position (device_id, x, y, yaw, recorded_at)
                                     VALUES ($1, $2, $3, $4, NOW())`,
                                    [deviceId, x, y, yaw ?? 0]
                                );
                            }
                        } catch { /* skip position errors */ }
                    }
                }
                // Handle BATTERY dari Robot
                else if (msg.code === 'BATTERY') {
                    const robotId = msg.data?.robot_id;
                    const batteryPercent = msg.data?.battery_percent ?? msg.data?.battery_level;
                    const voltage = msg.data?.voltage;
                    if (robotId && batteryPercent !== undefined) {
                        try {
                            const deviceRows = await query<{ device_id: number }>(
                                `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`, [robotId]
                            );
                            const deviceId = deviceRows[0]?.device_id;
                            if (deviceId) {
                                await query(
                                    `INSERT INTO h_battery (device_id, battery_percent, voltage, recorded_at)
                                     VALUES ($1, $2, $3, NOW())`,
                                    [deviceId, batteryPercent, voltage ?? null]
                                );
                            }
                        } catch { /* skip battery errors */ }
                    }
                }
                // Handle MAPPING_FLAG ACK dari Robot — insert m_goal dari pose yang dikirim robot
                // Robot kirim ACK ber-bentuk {code:'ACK', data:{command_id:'MAPPING_FLAG', status:'FLAGGED', x,y,yaw,label}}.
                // Bentuk `code:'MAPPING_FLAG'` dipertahankan untuk pertahanan echo UI.
                else if (msg.code === 'MAPPING_FLAG' ||
                         (msg.code === 'ACK' && msg.data?.command_id === 'MAPPING_FLAG' && msg.data?.status === 'FLAGGED')) {
                    const robotId = msg.data?.robot_id;
                    const { x, y, yaw } = msg.data || {};
                    const goalName = msg.data?.goal_name ?? msg.data?.label;
                    // Gate: hanya insert bila robot benar-benar kirim pose (echo flag dari UI tanpa x/y)
                    if (robotId && x !== undefined && y !== undefined) {
                        try {
                            const deviceRows = await query<{ device_id: number; active_map_id: number | null }>(
                                `SELECT device_id, active_map_id FROM m_device WHERE device_code = $1 LIMIT 1`,
                                [robotId]
                            );
                            const device = deviceRows[0];
                            // map_id ikut active_map_id (NULL saat map baru → orphan); MAPPING_SAVE menempelkannya
                            const activeMapId = device?.active_map_id ?? null;
                            await query(
                                `INSERT INTO m_goal (map_id, goal_name, goal_type, x, y, yaw, created_at)
                                 VALUES ($1, $2, 'CUSTOM', $3, $4, $5, NOW())`,
                                [activeMapId, goalName ?? `Flag_${new Date().getTime()}`, x, y, yaw ?? null]
                            );
                            console.log(`[WS Robot] 📍 Mapping flag CUSTOM goal: ${goalName} (${x}, ${y}, ${yaw}) → map ${activeMapId ?? 'orphan'}`);
                        } catch (err) {
                            console.error('[WS Robot] Failed to insert mapping flag goal:', err);
                        }
                    }
                }
                // Handle MAPPING_SAVE ACK dari Robot — tanda upload peta selesai/gagal.
                // Frontend menunggu ACK ini sebelum mengirim MAPPING_STOP.
                else if (msg.code === 'ACK' && msg.data?.command_id === 'MAPPING_SAVE' &&
                         (msg.data?.status === 'SAVED' || msg.data?.status === 'UPLOAD_FAILED')) {
                    S.mappingSaveAck = { status: msg.data.status as 'SAVED' | 'UPLOAD_FAILED', at: Date.now() };
                    console.log(`[WS Robot] 🗺️ Mapping save ACK: ${msg.data.status}`);
                }
                // Handle ACK, INIT, and DISCONNECT dari Robot
                else if (msg.code === 'ACK' || msg.code === 'INIT' || msg.code === 'DISCONNECT' || (!msg.code && msg.origin_id && msg.message_id)) {
                    const actualCode = msg.code || 'DISCONNECT';

                    console.log(`[WS Robot] 🔄 Status Update: ${actualCode}`, msg.data?.status || '');
                    try {
                        let deviceId = null;
                        const robotId = msg.data?.robot_id || msg.origin_id;
                        if (robotId) {
                            const deviceRows = await query<{ device_id: number }>(
                                `SELECT device_id FROM m_device WHERE device_code = $1 LIMIT 1`,
                                [robotId]
                            );
                            deviceId = deviceRows[0]?.device_id ?? null;
                        }
                        if (deviceId) {
                            await query(
                                `INSERT INTO h_ws_traffic (device_id, direction, code, payload, remote_addr, recorded_at)
                                 VALUES ($1, 'IN', $2, $3, '127.0.0.1', NOW())`,
                                [deviceId, actualCode, JSON.stringify(msg)]
                            );
                        }
                    } catch (err) {

                        console.error(`[WS Robot] Failed to log ${actualCode} to database:`, err);
                    }
                }
            } catch {
                // Not JSON, ignore
            }
        });
    } catch (err) {
        S.isConnecting = false;

        console.error('[WS Robot] Failed to create connection:', err);
        scheduleReconnect();
    }
}

function scheduleReconnect() {
    if (S.reconnectTimer) return;
    S.reconnectTimer = setTimeout(() => {
        S.reconnectTimer = null;
        const settings = getSettings();
        if (settings.isWsTurnedOn) {
            void connectWs();
        } else {
            console.log('[WS Robot] Reconnect skipped, WS is manually turned OFF.');
        }
    }, 5000);
}

export type WaitForConnectionResult = {
    success: true;
    ws: WSClass;
} | {
    success: false;
    reason: 'turned_off' | 'ws_module_missing' | 'ws_connect_failed' | 'si_timeout';
};

const MAX_SI_RETRIES = 3;
const SI_RETRY_INTERVAL_MS = 2000;

/**
 * Wait for WebSocket connection + active session (up to timeoutMs).
 * Returns { success, ws } if ready, { success, reason } if failed.
 * Retries SI handshake up to MAX_SI_RETRIES times if session not established.
 */
function waitForConnection(timeoutMs = 8000): Promise<WaitForConnectionResult> {
    const settings = getSettings();
    if (!settings.isWsTurnedOn) {
        console.warn('[WS Robot] WebSocket is manually turned OFF. Cannot connect.');
        return Promise.resolve({ success: false, reason: 'turned_off' });
    }

    // Fast path: already connected and session active
    if (S.wsInstance && S.wsInstance.readyState === 1 && S.isSessionActive) {
        return Promise.resolve({ success: true, ws: S.wsInstance });
    }

    // Ensure we're connecting
    if (!S.isConnecting && (!S.wsInstance || S.wsInstance.readyState !== 1)) {
        void connectWs();
    } else if (S.wsInstance && S.wsInstance.readyState === 1 && !S.isSessionActive) {
        sendSessionIdentify();
    }

    let siRetryCount = 0;

    return new Promise((resolve) => {
        const start = Date.now();
        const interval = setInterval(() => {
            // Success: connected + session active
            if (S.wsInstance && S.wsInstance.readyState === 1 && S.isSessionActive) {
                clearInterval(interval);
                resolve({ success: true, ws: S.wsInstance });
                return;
            }

            // Timeout: determine reason
            if (Date.now() - start > timeoutMs) {
                clearInterval(interval);
                if (!S.wsInstance || S.wsInstance.readyState !== 1) {
                    resolve({ success: false, reason: 'ws_connect_failed' });
                } else {
                    resolve({ success: false, reason: 'si_timeout' });
                }
                return;
            }

            // Retry SI if connected but session not active
            if (S.wsInstance && S.wsInstance.readyState === 1 && !S.isSessionActive && siRetryCount < MAX_SI_RETRIES) {
                const elapsed = Date.now() - start;
                if (elapsed > 3000 && elapsed > siRetryCount * SI_RETRY_INTERVAL_MS) {
                    siRetryCount++;
                    console.log(`[WS Robot] 🔄 Retrying SI handshake (${siRetryCount}/${MAX_SI_RETRIES})...`);
                    sendSessionIdentify();
                }
            }
        }, 100);
    });
}

// ============================================
// PUBLIC API
// ============================================

/**
 * Send a command to the robot via WebSocket.
 * Waits for connection + session before sending.
 */
export async function sendRobotCommand(cmd: RobotCommandPayload | MappingCommandPayload): Promise<{ sent: boolean; error?: string }> {
    const result = await waitForConnection(8000);

    if (!result.success) {
        const reasonMap: Record<string, string> = {
            turned_off: 'WebSocket is turned OFF — click Turn On first',
            ws_module_missing: 'WebSocket module (ws) not installed on server',
            ws_connect_failed: 'Cannot connect to WebSocket server — check network/server',
            si_timeout: 'Session Identify timeout — server did not acknowledge',
        };
        const errorMsg = reasonMap[result.reason] || 'WebSocket not connected or session not established';
        console.warn(`[WS Robot] Not ready: ${result.reason} — command will be queued in DB only`);
        return { sent: false, error: errorMsg };
    }

    try {
        const message = JSON.stringify(cmd);
        result.ws.send(message);

        console.log('[WS Robot] ✅ Command sent:', cmd.code, '| dest/goal:', cmd.code === 'OP' ? (cmd as RobotNavCommandPayload).data?.tray_tasks?.[0]?.goal_id : cmd.data && 'type' in cmd.data ? cmd.data.type : 'mapping');
        return { sent: true };
    } catch (err) {
        const error = err as Error;

        console.error('[WS Robot] Failed to send command:', error.message);
        return { sent: false, error: error.message };
    }
}

/**
 * Send a teleop (manual movement) command to the robot via WebSocket.
 */
export async function sendTeleopCommand(cmd: TeleopCommandPayload): Promise<{ sent: boolean; error?: string }> {
    const result = await waitForConnection(8000);

    if (!result.success) {
        const reasonMap: Record<string, string> = {
            turned_off: 'WebSocket is turned OFF',
            ws_connect_failed: 'Cannot connect to WebSocket server',
            si_timeout: 'Session Identify timeout',
        };
        return { sent: false, error: reasonMap[result.reason] || 'WebSocket not connected or session not established' };
    }

    try {
        const message = JSON.stringify(cmd);
        result.ws.send(message);
        return { sent: true };
    } catch (err) {
        const error = err as Error;
        return { sent: false, error: error.message };
    }
}

/**
 * Send a teleop done command to the robot via WebSocket.
 */
export async function sendTeleopDoneCommand(cmd: TeleopDoneCommandPayload): Promise<{ sent: boolean; error?: string }> {
    const result = await waitForConnection(8000);

    if (!result.success) {
        const reasonMap: Record<string, string> = {
            turned_off: 'WebSocket is turned OFF',
            ws_connect_failed: 'Cannot connect to WebSocket server',
            si_timeout: 'Session Identify timeout',
        };
        return { sent: false, error: reasonMap[result.reason] || 'WebSocket not connected or session not established' };
    }

    try {
        const message = JSON.stringify(cmd);
        result.ws.send(message);
        return { sent: true };
    } catch (err) {
        const error = err as Error;
        return { sent: false, error: error.message };
    }
}

/**
 * Send a talk on/off command to the robot via WebSocket.
 */
export async function sendTalkCommand(cmd: TalkCommandPayload): Promise<{ sent: boolean; error?: string }> {
    const result = await waitForConnection(8000);

    if (!result.success) {
        // [MOCK LOCAL MODE] Allow UI testing even if the websocket broker is offline
        console.log('[WS Robot] ⚠️ WS Offline: Simulating Talk Command for local testing:', cmd.data.action);
        if (cmd.data.action === 'TALK_ON') S.isListening = true;
        if (cmd.data.action === 'TALK_OFF') S.isListening = false;
        return { sent: true };
    }

    try {
        const message = JSON.stringify(cmd);
        result.ws.send(message);

        // Optimistically update backend state so frontend polling doesn't immediately overwrite UI to false
        if (cmd.data.action === 'TALK_ON') S.isListening = true;
        if (cmd.data.action === 'TALK_OFF') S.isListening = false;

        console.log('[WS Robot] 🎙️ Talk Command sent:', cmd.data.action);
        return { sent: true };
    } catch (err) {
        const error = err as Error;
        return { sent: false, error: error.message };
    }
}

/**
 * Check if the WebSocket is currently connected AND session is active
 */
export function isWsConnected(): boolean {
    return S.wsInstance !== null && S.wsInstance.readyState === 1 && S.isSessionActive;
}

/**
 * Get the current WebSocket UI ID used for the active session.
 * This should be used as ui_id in commands to match the session.
 */
export function getWsUiId(): string {
    return getSettings().uiId;
}

/**
 * Get the current listening status of the robot (Voice Control).
 */
export function getListeningStatus(): boolean {
    return S.isListening;
}

/**
 * Get the last MAPPING_SAVE ACK status received from the robot.
 * Returns null if no ACK received yet.
 */
export function getMappingSaveAck(): { status: 'SAVED' | 'UPLOAD_FAILED'; at: number } | null {
    return S.mappingSaveAck;
}

/**
 * SCAN terakhir dari robot, atau null bila belum ada / sudah basi (> maxAgeMs).
 */
export function getLatestScan(robotId: string, maxAgeMs = 5000): RobotScan | null {
    const scan = S.latestScans.get(robotId);
    if (!scan || Date.now() - scan.receivedAt > maxAgeMs) return null;
    return scan;
}

/**
 * Minta robot mulai/berhenti stream SCAN ke UI ini. Robot memakai lease: stream berhenti
 * sendiri setelah `seconds`, jadi pemanggil harus memperpanjang selama overlay dibuka.
 * WS gateway menyisipkan ui_id kita, robot membalas SCAN hanya ke UI ini.
 */
export async function sendScanStream(robotId: string, enable: boolean, seconds = 30): Promise<{ sent: boolean; error?: string }> {
    return sendRobotMessage('SCAN_STREAM', { robot_id: robotId, enable, seconds });
}

/**
 * Kirim satu pesan {code, data} ke robot lewat WS (data wajib berisi robot_id).
 * WS gateway menyisipkan ui_id kita sehingga robot bisa membalas ke UI ini.
 */
export async function sendRobotMessage(code: string, data: Record<string, unknown>): Promise<{ sent: boolean; error?: string }> {
    const result = await waitForConnection(8000);
    if (!result.success) {
        return { sent: false, error: result.reason === 'turned_off' ? 'WebSocket is turned OFF — klik Turn On dulu' : 'WebSocket tidak tersambung' };
    }
    try {
        result.ws.send(JSON.stringify({ code, data }));
        return { sent: true };
    } catch (err) {
        return { sent: false, error: (err as Error).message };
    }
}

function localizationMap(): Map<string, RobotLocalizationEntry> {
    return S.localization ?? (S.localization = new Map());
}

function recordLocalization(data: Omit<RobotLocalization, 'receivedAt'>) {
    const map = localizationMap();
    const status: RobotLocalization = { ...data, receivedAt: Date.now() };
    const prev = map.get(data.robot_id);
    // Riwayat langkah hanya untuk proses yang sama (run_id); proses baru → riwayat baru
    let events = prev && prev.status.run_id === status.run_id ? prev.events : [];
    if (status.step_label) {
        events = [...events, status].slice(-40);
    }
    map.set(data.robot_id, { status, events });
}

/** Status lokalisasi terakhir yang diketahui untuk robot (null bila belum pernah diterima). */
export function getLocalization(robotId: string): RobotLocalizationEntry | null {
    return localizationMap().get(robotId) ?? null;
}

/**
 * Minta status lokalisasi terbaru ke robot dan tunggu balasannya (maks waitMs).
 * Mengembalikan status yang diterima SETELAH permintaan dikirim, atau null bila robot tidak membalas.
 */
export async function requestLocalizationStatus(robotId: string, waitMs = 2500): Promise<RobotLocalizationEntry | null> {
    const sentAt = Date.now();
    const res = await sendRobotMessage('LOCALIZE_STATUS', { robot_id: robotId });
    if (!res.sent) return null;
    while (Date.now() - sentAt < waitMs) {
        const entry = getLocalization(robotId);
        if (entry && entry.status.receivedAt >= sentAt) return entry;
        await new Promise((r) => setTimeout(r, 100));
    }
    return null;
}

/**
 * Explicitly trigger a WebSocket connection (e.g., after login or settings change)
 * @param jwtToken JWT token for WS authentication (from client-side sessionStorage)
 */
export async function manualConnectWs(jwtToken?: string | null): Promise<void> {
    const settings = getSettings();
    if (!settings.isWsTurnedOn) {
        console.log('[WS Robot] 🛑 manualConnectWs skipped because WS is turned OFF.');
        cleanupOldConnection();
        return;
    }

    // Auto-fetch JWT if not provided
    let token = jwtToken;
    if (!token) {
        console.log('[WS Robot] 🔑 JWT token not provided, auto-fetching from tifa-be...');
        token = await fetchJwtToken();
    }

    if (token) {
        S.serverJwtToken = token;
        getSettings(); // ensure settings loaded
        saveSettings({ jwtToken: token }); // persist to file for hot-reload survival
        console.log('[WS Robot] 🔑 JWT token stored for WS authentication');
    } else {
        console.warn('[WS Robot] ⚠️ No JWT token available — SI will be sent without token (may fail)');
    }

    if (S.wsInstance && S.wsInstance.readyState === 1) {
        cleanupOldConnection();
    }
    await connectWs();
}

/**
 * Manually disconnect the WebSocket (Session Turn Off)
 */
export function disconnectWs(): void {
    console.log('[WS Robot] 🛑 WebSocket manually disconnected by user.');
    S.serverJwtToken = null;
    saveSettings({ jwtToken: undefined });
    cleanupOldConnection();
}

// REMOVED eager initialization
// void connectWs();

// Graceful shutdown to prevent zombie connections on Next.js hot reload
if (typeof process !== 'undefined') {
    const handleExit = () => {
        cleanupOldConnection();
    };
    process.on('SIGINT', handleExit);
    process.on('SIGTERM', handleExit);
}
