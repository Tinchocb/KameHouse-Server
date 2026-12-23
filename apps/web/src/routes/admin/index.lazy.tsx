import { createLazyFileRoute, useNavigate, Link } from "@tanstack/react-router"
import { m, AnimatePresence } from "framer-motion"
import * as React from "react"
import { cn } from "@/components/ui/core/styling"
import { Button, ButtonAnatomy } from "@/components/ui/button"
import {
    IconNavigationTv,
    IconNavigationFilm,
    IconStatusActivity,
    IconStatusHdd,
    IconStatusPulse,
    IconNavigationSearch,
    IconUiRefresh,
    IconUiLink,
    IconStatusDatabase,
    IconStatusImage,
    IconArrowRight,
    IconStatusCloud,
    IconNavigationLibrary,
    IconStatusZap,
    IconMediaWand,
    IconStatusMusic,
    IconUiCheckCircle,
    IconUiXCircle,
    IconUiAlertCircle,
    IconUiHelpCircle,
    IconStatusFile,
    IconUiSliders,
    IconNavigationUsers,
    IconUiSettings,
} from "@/components/ui/icons"
import { useScanLocalFiles } from "@/api/hooks/scan.hooks"
import { useGetLibraryStats, useGetTranscodeStats } from "@/api/hooks/admin.hooks"
import { useGetNotifications } from "@/api/hooks/notifications.hooks"
import { useGetFFmpegStatus } from "@/api/hooks/mediastream.hooks"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { SectionBar } from "@/components/ui/sectionbar"
import { ElasticCounter, LoadSwap } from "@/components/ui/kinetics"
import { PresenceSurface } from "@/components/ui/kinetics/presence-surface"
import { useReducedMotion, useSpringPreset, useMotionTier } from "@/components/ui/kinetics/hooks"
import { useIsMinimalistMode } from "@/lib/theme/use-classic-mode"
import { AdminHeaderActions } from "./-components/admin-header"
import { AdminTranscodePanel, AdminRowSkeletons, formatAppMemory } from "./-components/admin-transcode-panel"
import { ServerLogsViewer } from "@/components/settings/server-logs-viewer"

export const Route = createLazyFileRoute("/admin/")({
    component: AdminPage,
})

const ADMIN_PILLAR_GROUPS = [
    {
        id: "general" as const,
        label: "General",
    },
    {
        id: "operations" as const,
        label: "Operación y sistema",
    },
]

const ADMIN_PILLARS = [
    {
        id: "overview",
        group: "general" as const,
        label: "Resumen general",
        icon: IconStatusActivity,
        summary: "Estadísticas de la biblioteca, consumo de la app y actividad reciente del servidor.",
    },
    {
        id: "transcoding",
        group: "operations" as const,
        label: "Conversión de video",
        icon: IconStatusZap,
        summary: "Motor de reproducción, consumo exclusivo de la app y cola de conversión previa.",
    },
    {
        id: "library",
        group: "operations" as const,
        label: "Biblioteca y servicios",
        icon: IconNavigationLibrary,
        summary: "Escaneo local, coincidencia manual y estado de servicios externos.",
    },
    {
        id: "system",
        group: "operations" as const,
        label: "Sistema y registros",
        icon: IconUiSliders,
        summary: "Accesos de mantenimiento, configuración avanzada y visor de registros.",
    },
] as const

type AdminPillarId = (typeof ADMIN_PILLARS)[number]["id"]

interface PillarTransitionCustom {
    dir: 1 | -1
    travel: number
    enterDuration: number
    exitDuration: number
    ease: readonly [number, number, number, number]
    reduceMotion: boolean
}

const pillarContentVariants = {
    initial: ({ dir, travel, reduceMotion }: PillarTransitionCustom) => ({
        opacity: reduceMotion ? 1 : 0,
        y: dir * travel,
    }),
    animate: ({ enterDuration, ease }: PillarTransitionCustom) => ({
        opacity: 1,
        y: 0,
        transition: { duration: enterDuration, ease },
    }),
    exit: ({ dir, travel, exitDuration, ease }: PillarTransitionCustom) => ({
        opacity: 0,
        y: -dir * Math.round(travel * 0.5),
        transition: { duration: exitDuration, ease },
    }),
}

function AdminPage() {
    const [activeTab, setActiveTab] = React.useState<AdminPillarId>("overview")
    const [prevTab, setPrevTab] = React.useState<AdminPillarId>(activeTab)
    const [pillarDirection, setPillarDirection] = React.useState<1 | -1>(1)
    if (activeTab !== prevTab) {
        const prevIdx = ADMIN_PILLARS.findIndex((p) => p.id === prevTab)
        const nextIdx = ADMIN_PILLARS.findIndex((p) => p.id === activeTab)
        setPrevTab(activeTab)
        if (prevIdx !== -1 && nextIdx !== -1) {
            setPillarDirection(nextIdx >= prevIdx ? 1 : -1)
        }
    }
    const { data: trStats } = useGetTranscodeStats()
    const reduceMotion = Boolean(useReducedMotion())
    const motionTier = useMotionTier()
    const isMinimalist = useIsMinimalistMode()
    const desktopPillarSpring = useSpringPreset("entrance")
    const desktopIndicatorSpring = useSpringPreset("tabIndicator")
    const pillarCustom: PillarTransitionCustom = {
        dir: pillarDirection,
        travel: !reduceMotion && motionTier === "full" ? (isMinimalist ? 4 : 6) : 0,
        enterDuration: reduceMotion ? 0 : isMinimalist ? 0.18 : 0.24,
        exitDuration: reduceMotion ? 0 : 0.09,
        ease: isMinimalist ? ([0.23, 1, 0.32, 1] as const) : ([0.22, 1, 0.36, 1] as const),
        reduceMotion,
    }

    const activePillar = React.useMemo(
        () => ADMIN_PILLARS.find((p) => p.id === activeTab) ?? ADMIN_PILLARS[0],
        [activeTab]
    )

    return (
        <div
            data-admin-page=""
            className="flex flex-col lg:flex-row min-h-full w-full text-on-surface-variant selection:bg-brand-accent/30 overflow-clip relative bg-transparent font-sans antialiased"
        >
            {/* ── Left Sidebar Nav for Desktop (mirrors Settings shell) ───────── */}
            <div className="flex w-full lg:w-auto lg:sticky top-0 lg:h-dvh shrink-0 self-start items-center pt-[calc(var(--chrome-top)+0.25rem)] pb-2 lg:pb-[calc(var(--chrome-top)+0.25rem)] px-4 lg:pr-0 pointer-events-none">
                <nav
                    aria-label="Secciones de administración"
                    data-liquid-surface="navigation"
                    className="pointer-events-auto w-full lg:w-64 xl:w-[272px] max-h-full flex flex-col sectionbar rounded-3xl overflow-y-auto overflow-x-hidden no-scrollbar"
                >
                    {/* Sidebar header */}
                    <div className="relative z-10 px-5 pt-4 pb-3 lg:pt-5 lg:pb-4 border-b border-[var(--neutral-separator)]">
                        <h1 className="type-title text-label-1 select-none">
                            Administración
                        </h1>
                        <p className="type-caption text-on-surface-variant mt-0.5">
                            Panel del servidor
                        </p>
                    </div>

                    {/* Pillars grouped by category */}
                    <div className="relative z-10 p-3 flex lg:flex-col gap-1 lg:gap-3 w-full overflow-x-auto">
                        {ADMIN_PILLAR_GROUPS.map((group, groupIndex) => {
                            const groupPillars = ADMIN_PILLARS.filter((p) => p.group === group.id)
                            return (
                                <div
                                    key={group.id}
                                    className={cn(
                                        "flex lg:flex-col gap-1 shrink-0",
                                        groupIndex > 0 && "lg:pt-2.5 lg:border-t lg:border-[var(--neutral-separator)]"
                                    )}
                                >
                                    <span className="hidden lg:block px-3 pb-1 text-xs font-bold text-label-3 select-none">
                                        {group.label}
                                    </span>
                                    {groupPillars.map((pillar) => {
                                        const isActive = activeTab === pillar.id
                                        const Icon = pillar.icon
                                        return (
                                            <m.button
                                                key={pillar.id}
                                                type="button"
                                                aria-current={isActive ? "page" : undefined}
                                                whileTap={reduceMotion ? undefined : { scale: 0.97 }}
                                                transition={desktopPillarSpring}
                                                onClick={() => setActiveTab(pillar.id)}
                                                className={cn(
                                                    "w-auto lg:w-full flex items-center gap-3 px-3 py-2.5 rounded-2xl text-left group relative shrink-0 overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent",
                                                    "[transition:color_var(--duration-base)_var(--ease-smooth-out),background-color_var(--duration-base)_var(--ease-smooth-out)]",
                                                    isActive
                                                        ? "text-label-1"
                                                        : "text-on-surface-variant [@media(hover:hover)_and_(pointer:fine)]:hover:text-label-1 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)]"
                                                )}
                                            >
                                                {isActive && (
                                                    <m.div
                                                        layoutId="activeAdminPillarIndicator"
                                                        transition={desktopIndicatorSpring}
                                                        style={{ borderRadius: 16 }}
                                                        className="absolute inset-0 rounded-2xl bg-[var(--neutral-elev-3)] border border-[var(--neutral-separator)]"
                                                    >
                                                        <span className="absolute left-0 top-3 bottom-3 w-[3px] rounded-r-full bg-brand-accent" />
                                                    </m.div>
                                                )}
                                                <div
                                                    aria-hidden="true"
                                                    className={cn(
                                                        "w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border relative z-10",
                                                        "[transition:background-color_var(--duration-base)_var(--ease-smooth-out),border-color_var(--duration-base)_var(--ease-smooth-out),color_var(--duration-base)_var(--ease-smooth-out)]",
                                                        isActive
                                                            ? "bg-brand-accent/15 border-brand-accent/30 text-brand-accent-readable"
                                                            : "bg-[var(--neutral-elev-3)] border-[var(--neutral-separator)] text-on-surface-variant [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-label-1"
                                                    )}
                                                >
                                                    <Icon className="w-4 h-4" />
                                                </div>
                                                <div className="flex-1 min-w-0 relative z-10">
                                                    <span
                                                        className={cn(
                                                            "text-[13px] lg:text-sm block leading-snug font-semibold whitespace-nowrap truncate [transition:color_var(--duration-base)_var(--ease-smooth-out)]",
                                                            isActive ? "text-label-1" : "text-on-surface [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-label-1"
                                                        )}
                                                    >
                                                        {pillar.label}
                                                    </span>
                                                </div>
                                            </m.button>
                                        )
                                    })}
                                </div>
                            )
                        })}
                    </div>

                    {/* Ajustes: enlace de vuelta desde Administración */}
                    <div className="relative z-10 px-3 pb-3 pt-1 border-t border-[var(--neutral-separator)]">
                        <Link
                            to="/settings"
                            className="w-full flex items-center gap-3 px-3 py-2.5 rounded-2xl text-left group text-on-surface-variant focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-label-1 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] [transition:color_var(--duration-base)_var(--ease-smooth-out),background-color_var(--duration-base)_var(--ease-smooth-out)]"
                        >
                            <div aria-hidden="true" className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border bg-[var(--neutral-elev-3)] border-[var(--neutral-separator)]">
                                <IconUiSettings className="w-4 h-4" />
                            </div>
                            <div className="flex-1 min-w-0">
                                <span className="text-[13px] lg:text-sm block leading-snug font-semibold whitespace-nowrap truncate text-on-surface">Ajustes</span>
                            </div>
                        </Link>
                    </div>
                </nav>
            </div>

            {/* ── Main Content Area ────────────────────────────────────────────── */}
            <div className="min-w-0 flex-1 flex flex-col">
                <header className="shrink-0 pt-5 lg:pt-[calc(var(--chrome-top)+0.5rem)] pb-5 border-b border-[var(--neutral-separator)] sectionbar sectionbar-minimal">
                    <div className="w-full max-w-[1600px] px-4 sm:px-6 lg:px-8 xl:px-10">
                        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                            <div className="min-w-0">
                                <AnimatePresence mode="wait" initial={false} custom={pillarCustom}>
                                    <PresenceSurface
                                        key={activeTab}
                                        custom={pillarCustom}
                                        variants={pillarContentVariants}
                                        initial="initial"
                                        animate="animate"
                                        exit="exit"
                                    >
                                        <div className="flex items-center gap-3">
                                            <div aria-hidden="true" className="w-9 h-9 shrink-0 rounded-xl bg-surface-container border border-outline-variant/30 flex items-center justify-center overflow-hidden">
                                                <span className="flex">
                                                    {React.createElement(activePillar.icon, { className: "h-4 w-4 text-brand-accent" })}
                                                </span>
                                            </div>
                                            <h2 className="type-title text-on-surface text-balance">
                                                {activePillar.label}
                                            </h2>
                                        </div>
                                        <p className="mt-2 text-sm text-on-surface-variant text-pretty">
                                            {activePillar.summary}
                                        </p>
                                    </PresenceSurface>
                                </AnimatePresence>
                                <div className="h-[2px] w-12 bg-gradient-to-r from-label-3 to-transparent rounded-full mt-3" />
                            </div>
                            <AdminHeaderActions />
                        </div>
                    </div>
                </header>

                <div className="flex-1">
                    <div className="w-full max-w-[1600px] px-4 sm:px-6 lg:px-8 xl:px-10 py-4 sm:py-6 lg:py-7 pb-16 space-y-6">
                        <AnimatePresence mode="wait" initial={false} custom={pillarCustom}>
                            <PresenceSurface
                                key={activeTab}
                                custom={pillarCustom}
                                variants={pillarContentVariants}
                                initial="initial"
                                animate="animate"
                                exit="exit"
                            >
                                {activeTab === "overview" && (
                                    <div className="space-y-6">
                                        <AdminStatsGrid trStats={trStats} />
                                        <AdminRecentActivity />
                                    </div>
                                )}
                                {activeTab === "transcoding" && (
                                    <div className="space-y-6">
                                        <AdminSection
                                            title="Conversión de video"
                                            subtitle="Transcodificación en vivo: motor, CPU, memoria y GPU de la app"
                                            icon={IconStatusZap}
                                        >
                                            <AdminTranscodePanel trStats={trStats} />
                                        </AdminSection>
                                    </div>
                                )}
                                {activeTab === "library" && (
                                    <div className="space-y-6">
                                        <AdminSection
                                            title="Gestión de la biblioteca"
                                            subtitle="Escaneo y sincronización"
                                            icon={IconNavigationLibrary}
                                        >
                                            <AdminActionsGrid />
                                        </AdminSection>
                                        <AdminSection
                                            title="Servicios externos"
                                            subtitle="TMDB, AniList y otros"
                                            icon={IconStatusCloud}
                                        >
                                            <AdminServicesGrid />
                                        </AdminSection>
                                    </div>
                                )}
                                {activeTab === "system" && (
                                    <div className="space-y-6">
                                        <AdminSection
                                            title="Sistema"
                                            subtitle="Ajustes y monitoreo"
                                            icon={IconUiSliders}
                                        >
                                            <AdminSystemGrid />
                                        </AdminSection>
                                        <AdminSection
                                            title="Registros del servidor"
                                            subtitle="Visor y limpieza de los archivos de registro"
                                            icon={IconStatusFile}
                                        >
                                            <ServerLogsViewer />
                                        </AdminSection>
                                    </div>
                                )}
                            </PresenceSurface>
                        </AnimatePresence>
                    </div>
                </div>
            </div>
        </div>
    )
}

function AdminStatsGrid({ trStats }: { trStats?: ReturnType<typeof useGetTranscodeStats>["data"] }) {
    const { data: libStats } = useGetLibraryStats()

    const cpuPercent = trStats?.system?.cpuPercent?.toFixed(1) || "0.0"
    const memoryTotal = trStats?.system?.memoryTotal ? (trStats.system.memoryTotal / 1024 / 1024 / 1024).toFixed(1) : "0.0"
    const appMemoryDisplay = formatAppMemory(trStats?.system?.memoryUsed)

    const stats = React.useMemo(() => [
        { label: "Títulos", count: libStats?.totalMedia, change: "Series y películas", icon: IconNavigationTv, color: "var(--brand-accent-hex)" },
        { label: "Archivos", count: libStats?.totalLocalFiles, change: "En la biblioteca", icon: IconNavigationFilm, color: "var(--brand-accent-hex)" },
        { label: "CPU (app)", value: `${cpuPercent}%`, change: "Uso de la app", icon: IconStatusActivity, color: "var(--status-success)" },
        { label: "Memoria (app)", value: appMemoryDisplay, change: `De ${memoryTotal} GB totales`, icon: IconStatusHdd, color: "var(--brand-accent-hex)" },
        { label: "GPU (NVENC)", value: trStats?.transcoderInitialized && trStats.governor ? `${trStats.governor.activeNvenc} / ${trStats.governor.nvencCap}` : "Inactiva", change: "Sesiones de GPU activas", icon: IconNavigationTv, color: "var(--md-sys-color-on-surface-variant)" },
        { label: "Conversión previa", count: trStats?.preTranscodeQueue, change: "En cola", icon: IconStatusPulse, color: "var(--status-success)" },
    ], [libStats, trStats, cpuPercent, appMemoryDisplay, memoryTotal])

    return (
        <section aria-labelledby="stats-title">
            <h2 id="stats-title" className="sr-only">Estadísticas generales</h2>
            {/* Un solo contenedor de vidrio para los 6 datos: cada tarjeta suelta sumaba un blur. */}
            <div className="surface-content rounded-2xl p-3.5 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-shadow)]">
                {stats.map((stat) => (
                    <div key={stat.label} className="rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)] p-4 relative overflow-hidden group [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] transition-colors duration-base ease-smooth-out">
                        <div className="flex items-start justify-between">
                            <stat.icon size={22} className="text-on-surface-variant [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-on-surface transition-colors duration-fast ease-smooth-out" style={{ color: stat.color }} />
                        </div>
                        <div className="text-2xl font-display text-on-surface font-extrabold tracking-tight mt-3 tabular-nums">
                            {stat.count !== undefined ? (
                                <ElasticCounter value={stat.count} />
                            ) : (
                                stat.value
                            )}
                        </div>
                        <div className="text-xs mt-1">
                            <span className="text-on-surface font-semibold block truncate">{stat.label}</span>
                            <span className="text-label-2 text-xs truncate block mt-0.5">{stat.change}</span>
                        </div>
                    </div>
                ))}
            </div>
        </section>
    )
}

function AdminSection({
    title,
    subtitle,
    icon,
    children,
}: {
    title: string
    subtitle?: string
    icon?: React.ElementType
    children: React.ReactNode
}) {
    return (
        <SectionBar
            variant="content"
            label={title}
            description={subtitle}
            icon={icon}
        >
            <div className="pt-2">
                {children}
            </div>
        </SectionBar>
    )
}

function AdminActionsGrid() {
    const navigate = useNavigate()
    const { mutate: scanLibrary } = useScanLocalFiles()

    const actions: Array<{
        label: string
        desc: string
        icon: typeof IconNavigationSearch
        variant: "primary" | "secondary" | "outline"
        action: () => void
    }> = [
        { label: "Escanear biblioteca", desc: "Detecta archivos nuevos", icon: IconNavigationSearch, variant: "primary", action: () => scanLibrary({ mode: "fast", skipLockedFiles: false, skipIgnoredFiles: false }) },
        { label: "Escaneo profundo", desc: "Ignora la caché y analiza todo de nuevo", icon: IconUiRefresh, variant: "secondary", action: () => scanLibrary({ mode: "deep", skipLockedFiles: false, skipIgnoredFiles: false }) },
        { label: "Coincidencia manual", desc: "Vincula archivos sin identificar", icon: IconUiLink, variant: "outline", action: () => navigate({ to: "/settings", search: { tab: "library" } }) },
        { label: "Metadatos", desc: "Elige el proveedor y el idioma de los metadatos", icon: IconStatusDatabase, variant: "outline", action: () => navigate({ to: "/settings", search: { tab: "library" } }) },
        { label: "Rendimiento y video", desc: "Perfil de rendimiento y motor de video", icon: IconStatusImage, variant: "outline", action: () => navigate({ to: "/settings", search: { tab: "performance" } }) },
    ]

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
            {actions.map((action, i) => (
                <button
                    key={i}
                    type="button"
                    onClick={action.action}
                    className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background w-full text-left rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)] p-5 cursor-pointer transition-[background-color,transform] duration-fast ease-smooth-out [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] motion-safe:active:scale-[0.97] group flex flex-col justify-between"
                >
                    <div className="flex items-start gap-3.5">
                        <div className={cn(
                            "w-10 h-10 rounded-xl flex items-center justify-center shrink-0 transition-transform duration-fast ease-smooth-out",
                            action.variant === "primary" && "bg-brand-accent/15 text-brand-accent-readable border border-brand-accent/25",
                            action.variant === "secondary" && "bg-brand-accent/15 text-brand-accent-readable border border-brand-accent/25",
                            action.variant === "outline" && "bg-[var(--neutral-elev-3)] border border-[var(--neutral-separator)] text-on-surface-variant",
                        )}>
                            <action.icon size={20} strokeWidth={2.5} />
                        </div>
                        <div className="flex-1 min-w-0">
                            <h3 className="text-sm font-bold text-on-surface">{action.label}</h3>
                            <p className="text-xs text-label-2 mt-0.5">{action.desc}</p>
                        </div>
                        <IconArrowRight size={18} className="text-label-2 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-brand-accent motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5 transition-[transform,color] duration-fast ease-smooth-out shrink-0 mt-0.5" />
                    </div>
                </button>
            ))}
        </div>
    )
}

function AdminServicesGrid() {
    const { data: settings } = useGetSettings()
    const { data: ffmpegStatus } = useGetFFmpegStatus()
    const tmdbConfigured = Boolean(settings?.library?.tmdbApiKey)
    const hasPaths = Boolean((settings?.library?.seriesPaths?.length ?? 0) > 0 || (settings?.library?.moviePaths?.length ?? 0) > 0)
    const ffmpegReady = Boolean(ffmpegStatus?.ffmpegAvailable)

    const services = [
        {
            name: "TMDB",
            status: tmdbConfigured ? "connected" : "disconnected",
            desc: "Metadatos y pósters de películas y series",
            lastSync: tmdbConfigured ? "Vinculado" : "Sin configurar",
            icon: IconStatusCloud,
            tab: "library",
        },
        {
            name: "AniList",
            status: "unknown",
            desc: "Metadatos canónicos de anime y personajes",
            lastSync: "No monitoreado",
            icon: IconStatusDatabase,
            tab: "library",
        },
        {
            name: "Biblioteca local",
            status: hasPaths ? "connected" : "disconnected",
            desc: "Carpetas locales vigiladas en tiempo real",
            lastSync: hasPaths ? "Monitoreado" : "Sin carpetas",
            icon: IconNavigationLibrary,
            tab: "library",
        },
        {
            name: "Motor de video (FFmpeg)",
            status: ffmpegReady ? "connected" : "disconnected",
            desc: "Aceleración por GPU y conversión de video HLS",
            lastSync: ffmpegReady ? "Listo" : "No instalado",
            icon: IconStatusZap,
            tab: "performance",
        },
        {
            name: "Progreso e intros",
            status: settings?.library?.enableWatchContinuity ? "connected" : "disconnected",
            desc: "Historial de reproducción y detección de intros y créditos",
            lastSync: settings?.library?.enableWatchContinuity ? "Activo" : "Desactivado",
            icon: IconMediaWand,
            tab: "playback",
        },
        {
            name: "Música y sonidos",
            status: "unknown",
            desc: "Música de fondo y sonidos de la interfaz",
            lastSync: "No monitoreado",
            icon: IconStatusMusic,
            tab: "playback",
        },
    ]

    const getStatusConfig = (status: string) => {
        switch (status) {
            case "connected": return { color: "var(--status-success)", label: "Conectado", icon: IconUiCheckCircle }
            case "disconnected": return { color: "var(--md-sys-color-on-surface-variant)", label: "Desconectado", icon: IconUiXCircle }
            case "error": return { color: "var(--status-error)", label: "Error", icon: IconUiAlertCircle }
            case "unknown": return { color: "var(--md-sys-color-on-surface-variant)", label: "No monitoreado", icon: IconUiHelpCircle }
            default: return { color: "var(--md-sys-color-on-surface-variant)", label: "Desconocido", icon: IconUiHelpCircle }
        }
    }

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
            {services.map((service, i) => {
                const status = getStatusConfig(service.status)
                return (
                    <div key={i} className="rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)] p-5 transition-[background-color,border-color] duration-base ease-smooth-out [@media(hover:hover)_and_(pointer:fine)]:hover:border-[var(--neutral-separator)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] flex flex-col justify-between">
                        <div className="flex items-start justify-between gap-3">
                            <div className="flex items-start gap-3.5 min-w-0">
                                <div className="w-10 h-10 rounded-xl bg-[var(--neutral-elev-3)] border border-[var(--neutral-separator)] flex items-center justify-center shrink-0">
                                    <service.icon size={20} className="text-label-2" />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <h3 className="text-sm font-bold text-on-surface truncate">{service.name}</h3>
                                    <p className="text-xs text-label-2 mt-0.5 line-clamp-2">{service.desc}</p>
                                </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                                <status.icon size={14} className="shrink-0" style={{ color: status.color }} />
                                <span className="text-xs font-bold" style={{ color: status.color }}>{status.label}</span>
                            </div>
                        </div>
                        <div className="mt-4 pt-3.5 border-t border-[var(--neutral-separator)] flex items-center justify-between">
                            <span className="text-xs text-label-2">Estado: <span className="text-on-surface ml-1">{service.lastSync}</span></span>
                            <Link
                                to="/settings"
                                search={{ tab: service.tab }}
                                data-intent="outline"
                                data-size="sm"
                                className={cn(ButtonAnatomy.root({ intent: "outline", size: "sm" }), "transition-[transform,background-color,border-color,color,box-shadow,filter] duration-fast ease-out-strong motion-safe:active:scale-[0.97]")}
                            >
                                Configurar
                            </Link>
                        </div>
                    </div>
                )
            })}
        </div>
    )
}

function AdminSystemGrid() {
    const navigate = useNavigate()

    const items = [
        { label: "Registros y diagnóstico", desc: "Ver informes y eventos del sistema", icon: IconStatusFile, action: () => navigate({ to: "/settings", search: { tab: "system" } }) },
        { label: "Ajustes avanzados", desc: "Ajustes de rendimiento y hardware", icon: IconUiSliders, action: () => navigate({ to: "/settings", search: { tab: "performance" } }) },
        { label: "Carpetas de la biblioteca", desc: "Gestiona las carpetas de series y películas", icon: IconNavigationUsers, action: () => navigate({ to: "/settings", search: { tab: "library" } }) },
        { label: "Respaldo y base de datos", desc: "Copias de seguridad y mantenimiento", icon: IconStatusHdd, action: () => navigate({ to: "/settings", search: { tab: "system" } }) },
        { label: "Apariencia y temas", desc: "Personalización visual y eras", icon: IconUiRefresh, action: () => navigate({ to: "/settings", search: { tab: "appearance" } }) },
    ]

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
            {items.map((item, i) => (
                <button key={i} type="button" onClick={item.action} className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background w-full text-left rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)] p-5 cursor-pointer transition-[background-color,transform] duration-fast ease-smooth-out [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] motion-safe:active:scale-[0.97] group flex flex-col justify-between">
                    <div className="flex items-start gap-3.5">
                        <div className="w-10 h-10 rounded-xl bg-[var(--neutral-elev-3)] border border-[var(--neutral-separator)] flex items-center justify-center transition-[background-color,border-color] duration-fast ease-smooth-out shrink-0">
                            <item.icon size={20} className="text-label-2" />
                        </div>
                        <div className="flex-1 min-w-0">
                            <h3 className="text-sm font-bold text-on-surface">{item.label}</h3>
                            <p className="text-xs text-label-2 mt-0.5">{item.desc}</p>
                        </div>
                        <IconArrowRight size={18} className="text-label-2 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-brand-accent motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-0.5 transition-[transform,color] duration-fast ease-smooth-out shrink-0 mt-0.5" />
                    </div>
                </button>
            ))}
        </div>
    )
}

function AdminRecentActivity() {
    const navigate = useNavigate()
    const { data: notifData, isLoading } = useGetNotifications()
    const notifications = (notifData?.notifications ?? []).slice(0, 6)

    const iconForType = (type: string) => {
        switch (type) {
            case "scanner": return { icon: IconNavigationSearch, color: "var(--status-success)" }
            case "mediastream": return { icon: IconStatusZap, color: "hsl(var(--brand-accent))" }
            default: return { icon: IconStatusActivity, color: "var(--brand-accent-hex)" }
        }
    }

    return (
        <SectionBar
            variant="content"
            label="Actividad reciente"
            description="Eventos del sistema y sincronizaciones automáticas"
            icon={IconStatusActivity}
            action={
                <Button
                    intent="outline"
                    size="sm"
                    onClick={() => navigate({ to: "/settings", search: { tab: "system" } })}
                    rightIcon={<IconArrowRight size={13} strokeWidth={2.5} />}
                >
                    Abrir ajustes del sistema
                </Button>
            }
        >
            <div className="pt-2">
                <LoadSwap
                    className="space-y-2.5"
                    loading={isLoading}
                    skeleton={
                        <div role="status" aria-label="Cargando actividad" className="space-y-2.5">
                            <AdminRowSkeletons count={3} />
                        </div>
                    }
                >
                    {notifications.length === 0 ? (
                        <p className="text-xs text-label-2">Sin actividad reciente.</p>
                    ) : (
                        notifications.map((n) => {
                            const cfg = iconForType(n.type)
                            return (
                                <div key={n.id} className="flex items-start gap-3.5 p-3.5 rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] transition-colors duration-fast ease-smooth-out">
                                    <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style={{ background: `color-mix(in srgb, ${cfg.color} 12%, transparent)`, color: cfg.color }}>
                                        <cfg.icon size={16} strokeWidth={2.5} />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <p className="text-xs font-medium text-on-surface">{n.title}: {n.message}</p>
                                        <p className="text-xs text-label-2 mt-0.5">{n.createdAt ? new Date(n.createdAt).toLocaleString() : ""}</p>
                                    </div>
                                    <span className="text-xs text-label-2 shrink-0 mt-0.5">{n.type === "scanner" ? "Escáner" : n.type === "mediastream" ? "Reproducción" : "Sistema"}</span>
                                </div>
                            )
                        })
                    )}
                </LoadSwap>
            </div>
        </SectionBar>
    )
}
