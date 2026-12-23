// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "metalfx": Settings section for Apple MetalFX 4K AI Upscaler.

const React = require('react');
const { forwardRef } = React;
const { Toggle } = require('stremio/components');
const { Section, Option } = require('stremio/routes/Settings/components');
const { useMetalFx } = require('./useMetalFx');
const styles = require('./Settings.less');

const Settings = forwardRef((_props, ref) => {
    const { isNativeMac, active, toggle, telemetry } = useMetalFx(null);

    const isIpadApp = typeof window !== 'undefined' && window.cinemaNative && window.cinemaNative.platform === 'ipados';
    return (
        <Section ref={ref} label={'Picture Upscaler'}>
            <div className={styles['hint']}>
                Enhances video on your {isIpadApp ? 'iPad' : 'Mac'} while it plays, with no server transcoding.
                {isIpadApp
                    ? ' 720p and smaller go through Apple\u2019s video AI scaler; larger video uses MetalFX.'
                    : ' Video is resized to the screen with Apple MetalFX.'}
            </div>

            <Option label={'Enhance picture'}>
                <Toggle
                    tabIndex={-1}
                    checked={active}
                    onClick={() => toggle()}
                />
            </Option>

            <details className={styles['benchmark-details']}>
                <summary className={styles['benchmark-summary']}>
                    About Apple MetalFX architecture & reference benchmark
                </summary>
                <div className={styles['benchmark-card']}>
                    <div className={styles['benchmark-header']}>
                        <span className={styles['chip']}>Reference benchmark: Apple M4</span>
                        <span className={styles['target']}>Target: 4K UHD (3840x2160)</span>
                    </div>
                    <div className={styles['grid']}>
                        <div className={styles['stat']}>
                            <div className={styles['value']}>5.416 ms</div>
                            <div className={styles['label']}>GPU Latency</div>
                        </div>
                        <div className={styles['stat']}>
                            <div className={styles['value']}>184.6 FPS</div>
                            <div className={styles['label']}>Max Throughput</div>
                        </div>
                        <div className={styles['stat']}>
                            <div className={styles['value']}>13.0%</div>
                            <div className={styles['label']}>24 FPS Budget</div>
                        </div>
                        <div className={styles['stat']}>
                            <div className={styles['value']}>+327%</div>
                            <div className={styles['label']}>Peak Sharpness</div>
                        </div>
                    </div>
                </div>
            </details>

            <div className={styles['footer']}>
                {isNativeMac ? (
                    <span className={styles['status-active']}>
                        ● Native {isIpadApp ? 'iPadOS' : 'macOS Desktop'} Engine Connected
                        {active && telemetry.inWidth && telemetry.outWidth && (telemetry.inWidth !== telemetry.outWidth || telemetry.inHeight !== telemetry.outHeight)
                            ? ` (${telemetry.inWidth}x${telemetry.inHeight} → ${telemetry.outWidth}x${telemetry.outHeight})`
                            : ''}
                    </span>
                ) : (
                    <span className={styles['status-web']}>
                        Native desktop app required for hardware-accelerated MetalFX. When streaming in the
                        macOS app, Apple Silicon executes MetalFX in real-time.
                    </span>
                )}
            </div>
        </Section>
    );
});

Settings.displayName = 'MetalFxSettings';

module.exports = Settings;
