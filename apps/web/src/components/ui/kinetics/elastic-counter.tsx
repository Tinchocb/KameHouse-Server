import * as React from "react"
import { m, AnimatePresence, type Variants } from "framer-motion"
import { cn } from "@/components/ui/core/styling"
import { useSpringPreset, useReducedMotion } from "./hooks"

interface ElasticCounterProps {
    value: number
    className?: string
}

/**
 * Dirección como un cuentakilómetros: si el número sube, el nuevo entra desde abajo y
 * el viejo sale hacia arriba; si baja (una cuenta regresiva), al revés.
 */
const rollVariants: Variants = {
    enter: (dir: number) => ({ y: dir * 16, opacity: 0 }),
    center: { y: 0, opacity: 1 },
    exit: (dir: number) => ({ y: dir * -16, opacity: 0 }),
}

function AnimatedElasticCounter({ value, dir, className }: { value: number; dir: number; className?: string }) {
    const spring = useSpringPreset("elasticCounter")
    const prefersReduced = useReducedMotion()

    if (prefersReduced) {
        return <span className={cn("font-mono tabular-nums", className)}>{value}</span>
    }

    return (
        // `relative`: con popLayout el número que sale pasa a `position: absolute` respecto de su
        // offsetParent; sin un contador posicionado escapaba del recorte de overflow-hidden.
        <span className={cn("relative inline-flex overflow-hidden font-mono tabular-nums", className)}>
            <AnimatePresence mode="popLayout" initial={true} custom={dir}>
                <m.span
                    key={value}
                    custom={dir}
                    variants={rollVariants}
                    initial="enter"
                    animate="center"
                    exit="exit"
                    transition={spring}
                    className="inline-block"
                >
                    {value}
                </m.span>
            </AnimatePresence>
        </span>
    )
}

export const ElasticCounter: React.FC<ElasticCounterProps> = ({ value, className }) => {
    // Dirección del último cambio, derivada durante el render (sin efecto extra).
    const [prev, setPrev] = React.useState(value)
    const [dir, setDir] = React.useState(-1)
    const [engaged, setEngaged] = React.useState(false)
    if (value !== prev) {
        setPrev(value)
        setDir(value > prev ? 1 : -1)
        if (!engaged) setEngaged(true)
    }

    if (!engaged) {
        return (
            <span className={cn("relative inline-flex overflow-hidden font-mono tabular-nums", className)}>
                <span className="inline-block">{value}</span>
            </span>
        )
    }

    return <AnimatedElasticCounter value={value} dir={dir} className={className} />
}

ElasticCounter.displayName = "ElasticCounter"
