'use client';

import React, { useEffect, useRef, useState } from 'react';
import { getRobots, getRobotScan, setRobotScanStream } from '@/lib/client-api';
import type { Robot } from '@/lib/types/database';
import type { RobotScan } from '@/lib/wsClient';

// Robot hanya stream SCAN selama lease aktif; diperpanjang sebelum habis.
const LEASE_SEC = 30;
const RENEW_MS = 20_000;
const POLL_MS = 1_000;

interface LiveLaserControlProps {
    mapId: number;
    /** Dipanggil tiap ada SCAN baru (null saat overlay dimatikan / data hilang). */
    onScan: (scan: RobotScan | null) => void;
}

/**
 * Tombol "Laser Live" di Map Viewer: minta robot (yang map aktifnya = map ini) mengirim titik
 * laser + skor kecocokan laser vs peta, lalu teruskan ke canvas peta.
 */
export default function LiveLaserControl({ mapId, onScan }: LiveLaserControlProps) {
    const [robots, setRobots] = useState<Robot[]>([]);
    const [robotCode, setRobotCode] = useState<string | null>(null);
    const [enabled, setEnabled] = useState(false);
    const [scan, setScan] = useState<RobotScan | null>(null);
    const [error, setError] = useState<string | null>(null);
    const onScanRef = useRef(onScan);
    useEffect(() => { onScanRef.current = onScan; }, [onScan]);

    // Robot yang sedang memakai map ini
    useEffect(() => {
        let alive = true;
        getRobots()
            .then((res) => {
                if (!alive) return;
                const list = (res.data ?? []).filter((r) => Number(r.active_map_id) === Number(mapId));
                setRobots(list);
                setRobotCode((prev) => prev ?? list[0]?.device_code ?? null);
            })
            .catch(() => alive && setRobots([]));
        return () => { alive = false; };
    }, [mapId]);

    // Lease + polling selama aktif
    useEffect(() => {
        if (!enabled || !robotCode) return;
        let alive = true;

        const renew = async () => {
            try {
                const res = await setRobotScanStream(robotCode, true, LEASE_SEC);
                if (alive) setError(res.sent ? null : (res.error || 'Gagal mengirim ke robot'));
            } catch {
                if (alive) setError('Gagal menghubungi server web');
            }
        };
        const poll = async () => {
            try {
                const res = await getRobotScan(robotCode);
                if (!alive) return;
                setScan(res.scan);
                onScanRef.current(res.scan);
            } catch { /* coba lagi di tick berikutnya */ }
        };

        void renew();
        void poll();
        const renewTimer = setInterval(renew, RENEW_MS);
        const pollTimer = setInterval(poll, POLL_MS);
        return () => {
            alive = false;
            clearInterval(renewTimer);
            clearInterval(pollTimer);
            setScan(null);
            onScanRef.current(null);
            void setRobotScanStream(robotCode, false).catch(() => undefined);
        };
    }, [enabled, robotCode]);

    if (robots.length === 0) {
        return (
            <span className="text-[11px] text-txt-sec" title="Laser live hanya untuk robot yang map aktifnya adalah map ini">
                Laser live: tidak ada robot aktif di map ini
            </span>
        );
    }

    const score = scan?.score ?? null;
    const scoreClass = score === null ? 'bg-slate-700 text-slate-200'
        : score >= 80 ? 'bg-emerald-600 text-white'
        : score >= 60 ? 'bg-amber-500 text-slate-950'
        : 'bg-rose-600 text-white';
    const status = !enabled ? null
        : error ? error
        : !scan ? 'Menunggu data robot…'
        : score === null ? 'Titik laser terlalu sedikit'
        : null;

    return (
        <div className="flex items-center gap-2">
            {robots.length > 1 && (
                <select
                    value={robotCode ?? ''}
                    onChange={(e) => setRobotCode(e.target.value)}
                    disabled={enabled}
                    className="bg-[#0f172a] border border-border-base rounded-md text-xs text-txt-main px-2 py-1"
                >
                    {robots.map((r) => (
                        <option key={r.device_id} value={r.device_code}>{r.device_name || r.device_code}</option>
                    ))}
                </select>
            )}
            <button
                onClick={() => setEnabled((v) => !v)}
                className={`px-3 py-1 text-xs font-bold rounded-md transition border ${enabled
                    ? 'bg-orange-500 text-slate-950 border-orange-400'
                    : 'text-txt-sec border-border-base hover:text-txt-main'}`}
                title="Tampilkan titik laser robot di atas peta. Posisi benar = titik oranye menempel di garis dinding."
            >
                Laser Live {enabled ? 'ON' : 'OFF'}
            </button>
            {enabled && (
                <span
                    className={`px-2 py-1 text-xs font-bold rounded-md ${scoreClass}`}
                    title={scan ? `${scan.hits}/${scan.valid} titik menempel di dinding (toleransi ${((scan.tolerance_m ?? 0) * 100).toFixed(0)} cm)` : undefined}
                >
                    Kecocokan {score === null ? '–' : `${score.toFixed(0)}%`}
                </span>
            )}
            {status && <span className="text-[11px] text-amber-300">{status}</span>}
        </div>
    );
}
