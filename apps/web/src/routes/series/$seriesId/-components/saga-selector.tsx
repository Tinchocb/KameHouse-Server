import type { SagaDTO } from "@/api/types/series.types"
import type { SagaDefinition } from "@/lib/config/dragonball_sagas"
import type { Anime_Episode } from "@/api/generated/types"
import { cn } from "@/components/ui/core/styling"
import { Button, IconButton } from "@/components/ui/button"
import { ArcCinematicCard } from "./arc-cinematic-card"
import { useState, useEffect, useRef, useCallback, useId } from "react"
import { m } from "framer-motion"
import { IconNavigationChevronRight, IconNavigationLayers, IconNavigationChevronLeft } from "@/components/ui/icons"
import { useSpringPreset } from "@/components/ui/kinetics/hooks"
import { ElasticCounter } from "@/components/ui/kinetics/elastic-counter"
import { prewarmImages, buildVideoThumbnailUrl } from "@/lib/helpers/images"
import { useIsMinimalistMode } from "@/lib/theme/use-classic-mode"

/** "(Relleno)" vive en los datos al final del título: se quita para mostrar solo el nombre. */
const FILLER_SUFFIX_RE = /\s*\(relleno\)\s*$/i

export function stripFillerSuffix(title: string): string {
  return title.replace(FILLER_SUFFIX_RE, "").trim()
}

const SCROLL_END_THRESHOLD = 4

function useScrollFadeMask() {
  const ref = useRef<HTMLDivElement>(null)
  const [isAtBottom, setIsAtBottom] = useState(true)

  const checkPosition = useCallback(() => {
    const el = ref.current
    if (!el) return
    if (el.scrollHeight <= el.clientHeight + SCROLL_END_THRESHOLD) {
      setIsAtBottom(true)
      return
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_END_THRESHOLD
    setIsAtBottom(atBottom)
  }, [])

  useEffect(() => {
    checkPosition()
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => checkPosition())
    ro.observe(el)
    window.addEventListener("resize", checkPosition, { passive: true })
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", checkPosition)
    }
  }, [checkPosition])

  return { ref, isAtBottom, checkPosition }
}

interface SagaSelectorProps {
  sagas: SagaDTO[]
  localSagas?: SagaDefinition[]
  sagasProgressMap?: Record<string, { watched: number; total: number; percent: number }>
  activeSagaId?: string
  onSelectSaga: (sagaId: string) => void
  activeSubSagaId?: string
  onSelectSubSaga?: (subSagaId: string) => void
  className?: string
  isCollapsed?: boolean
  onToggleCollapse?: () => void
  // New props for cinematic cards
  episodes?: Anime_Episode[]
  variant?: "default" | "modal"
}

export function SagaSelector({
  sagas,
  localSagas,
  sagasProgressMap,
  activeSagaId,
  onSelectSaga,
  activeSubSagaId,
  onSelectSubSaga,
  className,
  isCollapsed = false,
  onToggleCollapse,
  episodes,
  variant = "default",
}: SagaSelectorProps) {
  const [isSubMenuOpen, setIsSubMenuOpen] = useState(() => {
    return !!activeSubSagaId
  })
  const activeSaga = sagas.find(s => s.id === activeSagaId)
  const hasSubSagas = activeSaga?.subSagas && activeSaga.subSagas.length > 0
  const tabIndicatorSpring = useSpringPreset("tabIndicator")
  // layoutId propio por instancia: por debajo de lg conviven el panel de
  // escritorio (oculto) y el panel móvil, y framer compartiría el indicador.
  const layoutGroupId = useId()

  const { ref: mainListRef, isAtBottom: mainListIsAtBottom, checkPosition: mainListCheckPosition } = useScrollFadeMask()
  const { ref: subListRef, isAtBottom: subListIsAtBottom, checkPosition: subListCheckPosition } = useScrollFadeMask()

  const [prevSubSagaId, setPrevSubSagaId] = useState(activeSubSagaId)
  if (activeSubSagaId !== prevSubSagaId) {
    setPrevSubSagaId(activeSubSagaId)
    if (activeSubSagaId) {
      setIsSubMenuOpen(true)
    }
  }

  useEffect(() => {
    mainListCheckPosition()
  }, [sagas, mainListCheckPosition])

  useEffect(() => {
    if (isSubMenuOpen) {
      subListCheckPosition()
    }
  }, [isSubMenuOpen, activeSagaId, subListCheckPosition])

  const handleHoverSaga = useCallback((sagaId: string) => {
    if (!episodes?.length) return
    const sagaEps = episodes.filter(e => e.sagaId === sagaId)
    const urls = sagaEps.slice(0, 8).map(e => {
      if (e.episodeMetadata?.image) return e.episodeMetadata.image
      if (e.localFile?.path) return buildVideoThumbnailUrl(e.localFile)
      return undefined
    }).filter((u): u is string => Boolean(u))
    if (urls.length) prewarmImages(urls)
  }, [episodes])

  const isMinimalist = useIsMinimalistMode()

  // ── Modo Minimalista ──────────────────────────────────────────────────────
  if (isMinimalist) {
    if (isCollapsed) {
      return (
        <div className={cn("w-full flex flex-col items-center py-2 px-1 select-none", className)}>
          {onToggleCollapse && (
            <IconButton
              intent="ghost"
              size="sm"
              onClick={onToggleCollapse}
              title="Expandir panel de sagas"
              aria-label="Expandir panel de sagas"
              className="mb-2"
              icon={<IconNavigationChevronRight className="w-3.5 h-3.5 text-label-2" />}
            />
          )}
          <div className="flex flex-col items-center gap-1.5 pt-1">
            {sagas.map((saga, index) => {
              const isActive = saga.id === activeSagaId
              const orderNum = index + 1
              const orderFormatted = orderNum < 10 ? `0${orderNum}` : `${orderNum}`
              const localSaga = localSagas?.find(s => s.id === saga.id)
              const title = stripFillerSuffix(localSaga?.title || saga.name)
              const hasArcs = (saga.subSagas?.length || localSaga?.subSagas?.length || 0) > 0

              return (
                <Button
                  key={saga.id}
                  intent="ghost"
                  size="icon"
                  onClick={() => {
                    if (hasArcs && isActive && onToggleCollapse) {
                      setIsSubMenuOpen(true)
                      onToggleCollapse()
                      return
                    }
                    onSelectSaga(saga.id)
                  }}
                  title={title}
                  aria-label={title}
                  aria-current={isActive ? "true" : undefined}
                  aria-pressed={isActive}
                  className={cn(
                    "w-9 h-9 rounded-lg font-mono text-xs font-semibold tabular-nums",
                    isActive
                      ? "bg-[var(--minimal-fill-3)] text-[var(--minimal-text-1)] border border-[var(--minimal-line-4)]"
                      : "text-[var(--minimal-text-2)] hover:text-[var(--minimal-text-hi)]"
                  )}
                >
                  {orderFormatted}
                </Button>
              )
            })}
          </div>
        </div>
      )
    }

    const isModalMinimal = variant === "modal"
    return (
      <aside className={cn(isModalMinimal ? "w-full flex flex-col gap-1.5 select-none" : "sagas-sidebar-sticky w-full flex flex-col gap-1.5 select-none", className)}>
        {!isModalMinimal && (
          <div className="flex items-center justify-between pl-3 pr-1 mb-1">
            <span className="sidebar-header-label !mb-0 !pl-0">Sagas</span>
            {onToggleCollapse && (
              <IconButton
                intent="ghost"
                size="sm"
                onClick={onToggleCollapse}
                title="Colapsar panel de sagas"
                aria-label="Colapsar panel de sagas"
                icon={<IconNavigationChevronLeft className="w-3.5 h-3.5 text-label-2" />}
              />
            )}
          </div>
        )}
        <div className="flex flex-col gap-1">
          {sagas.map((saga, index) => {
            const isActive = saga.id === activeSagaId
            const orderNum = index + 1
            const orderFormatted = orderNum < 10 ? `0${orderNum}` : `${orderNum}`
            const localSaga = localSagas?.find(s => s.id === saga.id)
            const rawTitle = localSaga?.title || saga.name
            const title = stripFillerSuffix(rawTitle)
            const startEp = saga.startEp || localSaga?.startEp
            const endEp = saga.endEp || localSaga?.endEp
            const epRange = (startEp && endEp) ? `Eps. ${startEp}–${endEp}` : (saga.episodeRange ? `Eps. ${saga.episodeRange}` : "")
            const subList = saga.subSagas ?? []

            return (
              <div key={saga.id} className="flex flex-col gap-1">
                <button
                  type="button"
                  aria-current={isActive ? "true" : undefined}
                  onClick={() => onSelectSaga(saga.id)}
                  onMouseEnter={() => handleHoverSaga(saga.id)}
                  className={cn("saga-sidebar-item", isActive && "on")}
                >
                  <strong>{orderFormatted} · {title}</strong>
                  {epRange && <span>{epRange}</span>}
                </button>
                {isActive && subList.length > 0 && onSelectSubSaga && (
                  <div className="ml-3 pl-2.5 border-l border-[var(--minimal-line-2)] flex flex-col gap-0.5 py-0.5">
                    {subList.map((sub) => {
                      const isSubActive = sub.id === activeSubSagaId
                      const localSub = localSaga?.subSagas?.find(ss => ss.id === sub.id)
                      const subTitle = stripFillerSuffix(localSub?.title || sub.name)
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          aria-pressed={isSubActive}
                          onClick={() => onSelectSubSaga(isSubActive ? "" : sub.id)}
                          className={cn("saga-sidebar-subitem", isSubActive && "on")}
                        >
                          <span className="truncate">{subTitle}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </aside>
    )
  }

  // ── Colapsado: pastillas numéricas elegantes ──────────────────────────────
  if (isCollapsed) {
    return (
      <div className={cn(
        "sectionbar w-full max-h-[calc(100dvh-8rem)] flex flex-col items-center py-4 px-2 select-none",
        className
      )}>
        {onToggleCollapse && (
          <IconButton
            intent="ghost"
            size="md"
            onClick={onToggleCollapse}
            title="Expandir panel de sagas"
            aria-label="Expandir panel de sagas"
            className="mb-3"
            icon={<IconNavigationChevronRight className="w-4 h-4 text-brand-accent" />}
          />
        )}

        <div className="w-8 h-px bg-white/[0.06] my-1 shrink-0" />

        <div className="flex-1 w-full overflow-y-auto no-scrollbar flex flex-col items-center gap-2 pt-2 pb-2">
          {sagas.map((saga, index) => {
            const isActive = saga.id === activeSagaId
            const orderNum = index + 1
            const orderFormatted = orderNum < 10 ? `0${orderNum}` : `${orderNum}`
            const localSaga = localSagas?.find(s => s.id === saga.id)
            const title = localSaga?.title || saga.name
            const subSagasCount = saga.subSagas?.length || localSaga?.subSagas?.length || 0
            const hasArcs = subSagasCount > 0

            const handleCollapsedSelect = () => {
              // Single click: solo selecciona. Segundo click sobre la activa abre arcos.
              if (hasArcs && isActive) {
                setIsSubMenuOpen(true)
                if (onToggleCollapse) onToggleCollapse()
                return
              }
              onSelectSaga(saga.id)
            }

            const handleCollapsedOpenArcs = () => {
              if (!hasArcs) return
              if (saga.id !== activeSagaId) {
                onSelectSaga(saga.id)
              }
              setIsSubMenuOpen(true)
              if (onToggleCollapse) onToggleCollapse()
            }

            return (
              <Button
                key={saga.id}
                intent="ghost"
                size="icon"
                onClick={handleCollapsedSelect}
                onDoubleClick={hasArcs ? handleCollapsedOpenArcs : undefined}
                onMouseEnter={() => handleHoverSaga(saga.id)}
                title={hasArcs ? `${title} — doble click para ver arcos` : title}
                aria-label={title}
                aria-current={isActive ? "true" : undefined}
                className={cn(
                  "relative rounded-xl shrink-0 border font-mono font-bold text-xs select-none",
                  isActive
                    ? "text-on-surface border-brand-accent/40"
                    : "text-on-surface-variant [@media(hover:hover)_and_(pointer:fine)]:hover:text-on-surface border-white/[0.05] [@media(hover:hover)_and_(pointer:fine)]:hover:border-white/15"
                )}
              >
                {isActive && (
                  <m.div
                    layoutId={`${layoutGroupId}-activeCollapsedSagaPill`}
                    transition={tabIndicatorSpring}
                    className="saga-collapsed-active-pill absolute inset-0 rounded-xl bg-brand-accent/20 border border-brand-accent/40 pointer-events-none"
                  />
                )}
                <span className="relative z-10 tabular-nums">{orderFormatted}</span>
              </Button>
            )
          })}
        </div>
      </div>
    )
  }

  const isModal = variant === "modal"

  return (
      <div className={cn(
      isModal
        ? "w-full flex flex-col overflow-hidden relative"
        : "sectionbar w-full max-h-[calc(100dvh-8rem)] flex flex-col p-4 overflow-hidden relative rounded-2xl",
      className
    )}>
      {/* Sin AnimatePresence mode="wait": el modo espera 200ms con el panel
          vacío en cada toggle saga/sub-arco. Entrada CSS direccional. */}
      {!isSubMenuOpen || !hasSubSagas ? (
          <div
            key="main-menu"
            className="w-full h-full flex flex-col min-h-0 animate-slide-right"
            style={{ animationDuration: "var(--duration-base)", animationTimingFunction: "var(--ease-smooth-out)" }}
          >
            <div className="sectionbar-header mb-3 flex-shrink-0 min-h-8">
              <div className="flex items-center gap-3">
                <div className="sectionbar-header-icon">
                  <IconNavigationLayers className="w-4 h-4" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="sectionbar-header-title">
                    Sagas
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-3xs font-mono font-bold bg-white/10 text-on-surface-variant border border-white/10 tabular-nums">
                    <ElasticCounter value={sagas.length} />
                  </span>
                </div>
              </div>
              {onToggleCollapse && (
                <IconButton
                  intent="ghost"
                  size="md"
                  onClick={onToggleCollapse}
                  title="Colapsar panel de sagas"
                  aria-label="Colapsar panel de sagas"
                  icon={<IconNavigationChevronLeft className="w-4 h-4" />}
                />
              )}
            </div>

            <div className="relative flex-grow min-h-0 flex flex-col overflow-hidden">
              <div
                ref={mainListRef}
                onScroll={mainListCheckPosition}
                className={cn(
                  "flex flex-col gap-2.5 overflow-y-auto px-1.5 pt-1.5 no-scrollbar flex-grow min-h-0 pb-3 content-start",
                  !mainListIsAtBottom && "[-webkit-mask-image:linear-gradient(to_bottom,black_85%,transparent_100%)] [mask-image:linear-gradient(to_bottom,black_85%,transparent_100%)]"
                )}
              >
                {sagas.map((saga) => {
                  const isActive = saga.id === activeSagaId
                  const localSaga = localSagas?.find(s => s.id === saga.id)
                  const rawTitle = localSaga?.title || saga.name
                  const sagaTitle = stripFillerSuffix(rawTitle)
                  const startEp = saga.startEp || localSaga?.startEp
                  const endEp = saga.endEp || localSaga?.endEp
                  const episodeRangeText = (startEp && endEp) ? `EP. ${startEp} — ${endEp}` : (saga.episodeRange ? `EP. ${saga.episodeRange}` : `EP. 1 — 1`)
                  const subSagasCount = saga.subSagas?.length || localSaga?.subSagas?.length || 0
                  const progress = sagasProgressMap?.[saga.id]
                  const epCount = (endEp && startEp) ? endEp - startEp + 1 : (localSaga?.endEp && localSaga?.startEp ? localSaga.endEp - localSaga.startEp + 1 : 0)

                  const handleClick = () => {
                    // Single click: solo selecciona la saga (no abre arcos).
                    // Si ya está activa y tiene arcos, el segundo click simple
                    // también los abre (fallback táctil / teclado).
                    if (subSagasCount > 0 && isActive) {
                      setIsSubMenuOpen(true)
                      return
                    }
                    onSelectSaga(saga.id)
                  }

                  const handleDoubleClick = () => {
                    // Doble click: abre los arcos de la saga.
                    if (subSagasCount === 0) return
                    if (saga.id !== activeSagaId) {
                      onSelectSaga(saga.id)
                    }
                    setIsSubMenuOpen(true)
                  }

                  return (
                    <ArcCinematicCard
                      key={saga.id}
                      layoutId={`${layoutGroupId}-saga`}
                      topLeft={episodeRangeText}
                      topRight={subSagasCount > 0 ? `${subSagasCount} ${subSagasCount === 1 ? "ARCO" : "ARCOS"}` : undefined}
                      title={sagaTitle}
                      metaLeft={`${epCount} eps`}
                      isActive={isActive}
                      progressPercent={progress?.percent}
                      onClick={handleClick}
                      onDoubleClick={subSagasCount > 0 ? handleDoubleClick : undefined}
                      nativeTitle={subSagasCount > 0 ? `${sagaTitle} — doble click para ver arcos` : sagaTitle}
                      onHover={() => handleHoverSaga(saga.id)}
                    />
                  )
                })}
              </div>
            </div>
          </div>
        ) : (
          <div
            key="sub-menu"
            className="w-full h-full flex flex-col min-h-0 animate-slide-left"
            style={{ animationDuration: "var(--duration-base)", animationTimingFunction: "var(--ease-smooth-out)" }}
          >
            <div className="flex items-center gap-2 mb-3 px-1 flex-shrink-0">
              <Button
                intent="ghost"
                size="sm"
                onClick={() => {
                  setIsSubMenuOpen(false)
                  if (onSelectSubSaga && activeSubSagaId) {
                    onSelectSubSaga("")
                  }
                }}
                aria-label="Volver a sagas"
                title="Volver a sagas"
                leftIcon={<IconNavigationChevronLeft className="w-4 h-4 text-brand-accent" />}
                iconSpacing="0.25rem"
                className="px-2.5 text-xs font-semibold"
              >
                Sagas
              </Button>
              <span className="text-xs text-on-surface-variant/40">/</span>
              <span className="text-xs font-semibold text-on-surface truncate min-w-0 flex-1">
                {localSagas?.find(s => s.id === activeSaga?.id)?.title || activeSaga?.name}
              </span>
              {/* En la fila de migas (alto fijo por el Button sm): aparecer o
                  desaparecer no empuja la lista bajo el puntero. */}
              {activeSubSagaId && (
                <button
                  type="button"
                  onClick={() => {
                    if (onSelectSubSaga) onSelectSubSaga("")
                  }}
                  aria-label="Quitar filtro de sub-arco"
                  title="Quitar filtro de sub-arco"
                  className="ml-auto shrink-0 text-2xs font-mono font-semibold text-brand-accent-readable [@media(hover:hover)_and_(pointer:fine)]:hover:underline animate-fade-in [animation-duration:var(--duration-base)] [animation-timing-function:var(--ease-out)] motion-safe:active:scale-[0.97] transition-transform duration-fast ease-out-strong cursor-pointer"
                >
                  ✕ Quitar filtro
                </button>
              )}
            </div>

            <div className="flex-grow min-h-0 flex flex-col overflow-hidden relative">
              <div
                ref={subListRef}
                onScroll={subListCheckPosition}
                className={cn(
                  "flex flex-col gap-3 overflow-y-auto px-1.5 pt-1.5 no-scrollbar flex-grow min-h-0 pb-3 content-start",
                  !subListIsAtBottom && "[-webkit-mask-image:linear-gradient(to_bottom,black_85%,transparent_100%)] [mask-image:linear-gradient(to_bottom,black_85%,transparent_100%)]"
                )}
              >
                {(activeSaga?.subSagas || []).map((sub) => {
                  const isActive = sub.id === activeSubSagaId
                  const localSub = localSagas?.find(s => s.id === activeSaga?.id)?.subSagas?.find(ss => ss.id === sub.id)
                  const subTitle = stripFillerSuffix(localSub?.title || sub.name)
                  const startEp = sub.startEp || localSub?.startEp
                  const endEp = sub.endEp || localSub?.endEp
                  const episodeRangeText = (startEp && endEp) ? `EP. ${startEp} — ${endEp}` : (sub.episodeRange ? `EP. ${sub.episodeRange}` : `EP. 1 — 1`)
                  const epCount = (endEp && startEp) ? endEp - startEp + 1 : (localSub?.endEp && localSub?.startEp ? localSub.endEp - localSub.startEp + 1 : 0)

                  return (
                    <ArcCinematicCard
                      key={sub.id}
                      layoutId={`${layoutGroupId}-subsaga`}
                      topLeft={episodeRangeText}
                      title={subTitle}
                      metaLeft={`${epCount} eps`}
                      isActive={isActive}
                      onClick={() => {
                        const isSubActive = sub.id === activeSubSagaId
                        if (onSelectSubSaga) {
                          onSelectSubSaga(isSubActive ? "" : sub.id)
                        }
                      }}
                    />
                  )
                })}
              </div>
            </div>
          </div>
        )}
    </div>
  )
}
