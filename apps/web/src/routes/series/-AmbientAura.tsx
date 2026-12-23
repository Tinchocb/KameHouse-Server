import { memo } from 'react';
import { AnimatePresence, m } from 'framer-motion';
import { MOTION_DURATION, MOTION_EASE } from '@/components/ui/kinetics/tokens';
import { localImage } from '@/lib/helpers/images';

interface AmbientAuraProps {
    src: string | null;
    accent?: string | null;
    seriesKey?: string | number | null;
    allowGlowFx: boolean;
}

export const AmbientAura = memo(function AmbientAura({
    src,
    accent,
    seriesKey,
    allowGlowFx,
}: AmbientAuraProps) {
    const resolvedSrc = localImage(src);
    const targetOpacity = allowGlowFx ? 0.28 : 0.18;
    const auraKey = seriesKey != null ? String(seriesKey) : (resolvedSrc || accent || 'aura-empty');

    return (
        <div
            className="absolute -inset-16 pointer-events-none overflow-hidden transform-gpu"
            style={{
                filter: "blur(54px) saturate(135%)",
                maskImage: "radial-gradient(ellipse 105% 85% at 50% 30%, black 15%, transparent 85%)",
                WebkitMaskImage: "radial-gradient(ellipse 105% 85% at 50% 30%, black 15%, transparent 85%)",
            }}
        >
            <AnimatePresence mode="sync" initial={false}>
                <m.div
                    key={auraKey}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: MOTION_DURATION.verySlow, ease: MOTION_EASE.smoothOut }}
                    className="absolute inset-0 w-full h-full pointer-events-none transform-gpu"
                >
                    {resolvedSrc && (
                        <img
                            src={resolvedSrc}
                            alt=""
                            aria-hidden="true"
                            draggable={false}
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover object-[center_20%] pointer-events-none"
                            style={{
                                opacity: targetOpacity,
                            }}
                        />
                    )}
                    {accent && (
                        <div
                            aria-hidden="true"
                            data-testid="aura-accent"
                            className="absolute inset-0 pointer-events-none"
                            style={{
                                backgroundColor: `color-mix(in srgb, ${accent} 16%, transparent)`,
                                maskImage: 'radial-gradient(ellipse 85% 65% at 50% 35%, black 0%, transparent 70%)',
                                WebkitMaskImage: 'radial-gradient(ellipse 85% 65% at 50% 35%, black 0%, transparent 70%)',
                            }}
                        />
                    )}
                </m.div>
            </AnimatePresence>
        </div>
    );
});
