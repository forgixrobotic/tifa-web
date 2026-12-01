'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { emergencyStop, getRobotLocalization, localizeRobot } from '@/lib/client-api';
import type { RobotLocalization, RobotLocalizationEntry } from '@/lib/wsClient';

type Props = { robotCode: string; deviceId: number };

const STEPS: Record<string, string[]> = {
    AUTO: ['Memeriksa posisi saat ini', 'Mencoba posisi terakhir tersimpan', 'Mencari posisi di seluruh peta', 'Menuju HOME', 'Verifikasi posisi'],
    SET_POSE: ['Kalibrasi posisi manual'],
};

const STATE_UI: Record<string, { label: string; cls: string }> = {
    SIAP: { label: 'SIAP', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' },
    KALIBRASI: { label: 'KALIBRASI…', cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30 animate-pulse' },
    BELUM_KALIBRASI: { label: 'BELUM KALIBRASI', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30' },
    GAGAL: { label: 'GAGAL', cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30' },
};

const NO_UPDATE_WARN_MS = 15_000;
// Status lebih tua dari ini → tanya robot lagi (mis. robot baru restart setelah ganti map)
const STALE_MS = 8_000;
// Robot dianggap belum siap menerima perintah bila tidak ada status selama ini
const OFFLINE_MS = 20_000;

function fmtScore(s?: number | null) {
    return s === null || s === undefined || s < 0 ? null : `${s.toFixed(0)}%`;
}

/**
 * Lokalisasi robot di panel kontrol: status, Auto-Lokalisasi, kalibrasi manual di HOME,
 * EMERGENCY STOP (selalu terlihat) dan modal proses yang update realtime.
 */
export default function LocalizationPanel({ robotCode, deviceId }: Props) {
    const [entry, setEntry] = useState<RobotLocalizationEntry | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [modal, setModal] = useState<{ startedAt: number; kind: 'AUTO' | 'SET_POSE' } | null>(null);
    const [notice, setNotice] = useState<{ type: 'error' | 'ok'; text: string } | null>(null);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const firstLoad = useRef(true);
    const entryRef = useRef<RobotLocalizationEntry | null>(null);

    const status = entry?.status ?? null;
    const estop = Boolean(status?.estop);
    // State dari robot yang menentukan: SIAP/GAGAL/BELUM_KALIBRASI = proses selesai
    const running = status?.state === 'KALIBRASI';
    const fast = Boolean(modal) || running;

    const refresh = useCallback(async () => {
        try {
            const last = entryRef.current?.status.receivedAt ?? 0;
            const ask = firstLoad.current || Date.now() - last > STALE_MS;
            const res = await getRobotLocalization(robotCode, ask);
            firstLoad.current = false;
            entryRef.current = res.localization;
            setEntry(res.localization);
        } catch { /* coba lagi di tick berikutnya */ }
        setLoaded(true);
    }, [robotCode]);

    useEffect(() => {
        const tick = () => { void refresh(); setNow(Date.now()); };
        const first = setTimeout(tick, 0);
        const id = setInterval(tick, fast ? 1000 : 3000);
        return () => { clearTimeout(first); clearInterval(id); };
    }, [refresh, fast]);

    const flash = (type: 'error' | 'ok', text: string) => {
        setNotice({ type, text });
        setTimeout(() => setNotice(null), 5000);
    };

    const start = async (kind: 'AUTO' | 'SET_POSE') => {
        setBusyAction(kind);
        const startedAt = Date.now();
        const res = await localizeRobot(robotCode, deviceId, kind === 'AUTO' ? 'auto' : 'set-pose').catch(() => null);
        setBusyAction(null);
        if (!res?.sent) {
            flash('error', res?.error || 'Gagal mengirim perintah ke robot');
            return;
        }
        setModal({ startedAt, kind });
    };

    const cancel = async () => {
        await localizeRobot(robotCode, deviceId, 'cancel').catch(() => null);
    };

    const doEstop = async (reset: boolean) => {
        setBusyAction(reset ? 'RESET' : 'ESTOP');
        const res = await emergencyStop(robotCode, reset).catch(() => null);
        setBusyAction(null);
        if (!res?.sent) flash('error', res?.error || 'Perintah tidak terkirim — cek koneksi WebSocket');
        else flash('ok', reset ? 'E-STOP di-reset. Jalankan Auto-Lokalisasi sebelum robot dipakai.' : 'EMERGENCY STOP terkirim');
        void refresh();
    };

    const stateUi = status ? STATE_UI[status.state] : null;
    // Robot harus sudah membalas status baru-baru ini sebelum boleh diberi perintah kalibrasi
    const robotReady = Boolean(status) && now - (status?.receivedAt ?? 0) < OFFLINE_MS;

    return (
        <div className="mb-5 space-y-3">
            {/* Banner E-STOP */}
            {estop && (
                <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl bg-rose-600 text-white">
                    <div>
                        <p className="text-sm font-bold">ROBOT DIHENTIKAN DARURAT</p>
                        <p className="text-[11px] opacity-90">Semua perintah gerak ditolak sampai di-reset.</p>
                    </div>
                    <button
                        onClick={() => doEstop(true)}
                        disabled={busyAction !== null}
                        className="px-3 py-2 rounded-lg bg-white text-rose-700 text-xs font-bold hover:bg-rose-50 disabled:opacity-60"
                    >
                        Reset E-STOP
                    </button>
                </div>
            )}

            <div className="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-sidebar border border-border-base">
                <div className="flex items-center gap-2 mr-auto min-w-0">
                    <span className="text-xs font-semibold text-txt-main">Posisi robot</span>
                    {!loaded ? (
                        <span className="text-[11px] text-txt-sec">memuat…</span>
                    ) : stateUi ? (
                        <span className={`px-2 py-0.5 rounded-md border text-[11px] font-bold ${stateUi.cls}`}>
                            {stateUi.label}{fmtScore(status?.score) && status?.state === 'SIAP' ? ` · ${fmtScore(status?.score)}` : ''}
                        </span>
                    ) : (
                        <span className="text-[11px] text-txt-sec" title="Robot belum mengirim status lokalisasi">status belum diketahui</span>
                    )}
                    {loaded && !robotReady && (
                        <span className="text-[11px] text-amber-500">menunggu robot merespon…</span>
                    )}
                </div>

                <button
                    onClick={() => start('AUTO')}
                    disabled={!robotReady || estop || running || busyAction !== null}
                    title="Robot mencari posisinya sendiri di peta lalu kembali ke HOME"
                    className="px-3 py-2 rounded-lg bg-accent text-white text-xs font-semibold disabled:opacity-50"
                >
                    {busyAction === 'AUTO' ? 'Mengirim…' : 'Auto-Lokalisasi'}
                </button>
                <button
                    onClick={() => start('SET_POSE')}
                    disabled={!robotReady || estop || running || busyAction !== null}
                    title="Pakai bila robot SUDAH diletakkan tepat di stiker HOME, menghadap panah"
                    className="px-3 py-2 rounded-lg border border-border-base text-txt-main text-xs font-semibold hover:bg-elevated disabled:opacity-50"
                >
                    Kalibrasi di HOME
                </button>
                {running && !modal && (
                    <button
                        onClick={() => setModal({ startedAt: 0, kind: (status?.kind === 'SET_POSE' ? 'SET_POSE' : 'AUTO') })}
                        className="px-3 py-2 rounded-lg border border-blue-500/40 text-blue-500 text-xs font-semibold"
                    >
                        Lihat proses
                    </button>
                )}
                <button
                    onClick={() => doEstop(false)}
                    disabled={busyAction === 'ESTOP'}
                    title="Hentikan robot SEKARANG (tanpa konfirmasi)"
                    className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold tracking-wide shadow-[0_0_12px_rgba(225,29,72,0.45)] disabled:opacity-70"
                >
                    ■ E-STOP
                </button>
            </div>

            {notice && (
                <div className={`px-3 py-2 rounded-lg text-xs font-medium ${notice.type === 'error'
                    ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400'
                    : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'}`}>
                    {notice.text}
                </div>
            )}

            {modal && (
                <ProgressModal
                    robotCode={robotCode}
                    kind={modal.kind}
                    startedAt={modal.startedAt}
                    entry={entry}
                    now={now}
                    onEstop={() => doEstop(false)}
                    onCancel={cancel}
                    onRetry={() => start(modal.kind)}
                    onClose={() => setModal(null)}
                    onSuccess={(score) => {
                        setModal(null);
                        flash('ok', `Kalibrasi selesai — robot SIAP${fmtScore(score) ? ` (kecocokan ${fmtScore(score)})` : ''}.`);
                    }}
                />
            )}
        </div>
    );
}

function ProgressModal({ robotCode, kind, startedAt, entry, now, onEstop, onCancel, onRetry, onClose, onSuccess }: {
    robotCode: string;
    kind: 'AUTO' | 'SET_POSE';
    startedAt: number;
    entry: RobotLocalizationEntry | null;
    now: number;
    onEstop: () => void;
    onCancel: () => void;
    onRetry: () => void;
    onClose: () => void;
    onSuccess: (score?: number | null) => void;
}) {
    // Hanya tampilkan proses yang dimulai setelah modal dibuka (startedAt=0 → proses yang sedang jalan)
    const status = entry && entry.status.receivedAt >= startedAt ? entry.status : null;
    const events = status && entry ? entry.events.filter((e) => e.run_id === status.run_id && e.receivedAt >= startedAt) : [];
    const runKind = (status?.kind === 'SET_POSE' ? 'SET_POSE' : status?.kind === 'AUTO' ? 'AUTO' : kind);
    const labels = STEPS[runKind] ?? STEPS.AUTO;

    const lastByStep = new Map<number, RobotLocalization>();
    for (const e of events) if (e.step) lastByStep.set(e.step, e);

    const running = status?.state === 'KALIBRASI';
    const finished = Boolean(status) && !running;
    const succeeded = finished && status?.state === 'SIAP';

    // Berhasil → tampilkan hasil sebentar, lalu tutup otomatis
    const successRef = useRef(onSuccess);
    useEffect(() => { successRef.current = onSuccess; }, [onSuccess]);
    const finalScore = status?.score;
    useEffect(() => {
        if (!succeeded) return;
        const t = setTimeout(() => successRef.current(finalScore), 3000);
        return () => clearTimeout(t);
    }, [succeeded, finalScore]);
    const lastUpdate = status ? Math.max(0, Math.round((now - status.receivedAt) / 1000)) : null;
    const silent = running && status !== null && now - status.receivedAt > NO_UPDATE_WARN_MS;
    const waiting = !status && startedAt > 0;
    const elapsed = startedAt > 0 ? Math.max(0, Math.round((now - startedAt) / 1000)) : null;

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
            <div className="relative w-full max-w-md rounded-2xl bg-card-bg border border-border-base shadow-2xl overflow-hidden">
                <div className="px-5 py-4 border-b border-border-base flex items-center justify-between">
                    <div>
                        <p className="text-sm font-bold text-txt-main">Kalibrasi Posisi · {robotCode}</p>
                        <p className="text-[11px] text-txt-sec">
                            {runKind === 'AUTO' ? 'Robot mencari posisinya sendiri lalu kembali ke HOME' : 'Robot di stiker HOME'}
                        </p>
                    </div>
                    {elapsed !== null && <span className="text-xs font-mono text-txt-sec">{String(Math.floor(elapsed / 60)).padStart(2, '0')}:{String(elapsed % 60).padStart(2, '0')}</span>}
                </div>

                <ol className="px-5 py-4 space-y-3">
                    {labels.map((label, i) => {
                        const ev = lastByStep.get(i + 1);
                        const st = ev?.step_status ?? 'pending';
                        const icon = st === 'done' ? '✓' : st === 'running' ? '●' : st === 'skipped' ? '–' : st === 'failed' ? '✗' : '○';
                        const iconCls = st === 'done' ? 'text-emerald-500' : st === 'running' ? 'text-blue-500 animate-pulse'
                            : st === 'failed' ? 'text-rose-500' : 'text-txt-sec';
                        return (
                            <li key={label} className="flex gap-3">
                                <span className={`w-4 text-center font-bold ${iconCls}`}>{icon}</span>
                                <div className="min-w-0 flex-1">
                                    <p className={`text-xs font-semibold ${st === 'pending' ? 'text-txt-sec' : 'text-txt-main'}`}>
                                        {i + 1}. {label}
                                        {ev?.attempt ? <span className="font-normal text-txt-sec"> · percobaan {ev.attempt}</span> : null}
                                        {fmtScore(ev?.score) ? <span className="font-normal text-txt-sec"> · skor {fmtScore(ev?.score)}</span> : null}
                                    </p>
                                    {ev?.message && <p className="text-[11px] text-txt-sec">{ev.message}</p>}
                                </div>
                            </li>
                        );
                    })}
                </ol>

                <div className="px-5 pb-3 text-[11px] text-txt-sec space-y-1">
                    {waiting && <p>Menunggu balasan robot…</p>}
                    {status && (
                        <p>
                            Status: <span className="font-semibold text-txt-main">{STATE_UI[status.state]?.label ?? status.state}</span>
                            {lastUpdate !== null && <> · update terakhir {lastUpdate} dtk lalu</>}
                        </p>
                    )}
                    {silent && <p className="text-amber-500 font-semibold">Robot tidak merespon &gt; 15 detik. Tekan E-STOP bila robot bergerak tidak wajar.</p>}
                    {succeeded && (
                        <div className="mt-2 px-3 py-2 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400">
                            <p className="text-sm font-bold">✓ Kalibrasi selesai — robot SIAP</p>
                            <p className="text-[11px]">
                                {fmtScore(status?.score) ? `Kecocokan ${fmtScore(status?.score)}. ` : ''}Jendela ini menutup otomatis…
                            </p>
                        </div>
                    )}
                    {finished && status?.state !== 'SIAP' && (
                        <p className="text-rose-500 font-semibold">{status?.message || 'Kalibrasi tidak berhasil.'}</p>
                    )}
                </div>

                <div className="px-5 py-4 border-t border-border-base flex items-center gap-2">
                    <button
                        onClick={onEstop}
                        className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold tracking-wide"
                    >
                        ■ EMERGENCY STOP
                    </button>
                    <div className="ml-auto flex gap-2">
                        {running && (
                            <button onClick={onCancel} className="px-3 py-2 rounded-lg border border-border-base text-xs font-semibold text-txt-main hover:bg-elevated">
                                Batalkan
                            </button>
                        )}
                        {finished && status?.state !== 'SIAP' && !status?.estop && (
                            <button onClick={onRetry} className="px-3 py-2 rounded-lg bg-accent text-white text-xs font-semibold">
                                Coba lagi
                            </button>
                        )}
                        <button onClick={onClose} className="px-3 py-2 rounded-lg border border-border-base text-xs font-semibold text-txt-sec hover:text-txt-main">
                            {running ? 'Sembunyikan' : 'Tutup'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}
