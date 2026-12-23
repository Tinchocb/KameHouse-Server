import { errorText } from "@/api/client/error-messages"
import React, { useState } from "react"
import { type Control, Controller, useFormContext, useWatch } from "react-hook-form"
import { type SettingsFormInput } from "../index"
import { PathList, OsToggle, OsSelect, SettingsSubgroupHeader } from "../components"
import { SectionBar } from "@/components/ui/sectionbar"
import { SecretField } from "@/components/settings/secret-field"
import {
    IconNavigationTv,
    IconNavigationFilm,
    IconStatusZap,
    IconUiSpinner,
    IconStatusDatabase,
    IconUiTag,
    IconNavigationLayers,
} from "@/components/ui/icons"
import { toast } from "sonner"
import { buildApiQuery } from "@/api/client/requests"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { useQueryClient } from "@tanstack/react-query"
import { useScanLocalFiles } from "@/api/hooks/scan.hooks"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { Button } from "@/components/ui/button"
import { downloadMetadataBundle, importBundleFromFile } from "@/lib/share-bundles"
import { Download, Upload } from "lucide-react"

const DragonBallScannerLive = React.lazy(() =>
    import("../components/-dragonball-scanner-live").then(m => ({ default: m.DragonBallScannerLive }))
)

const TmdbMatchManual = React.lazy(() =>
    import("../components/-tmdb-match-manual").then(m => ({ default: m.TmdbMatchManual }))
)

const GoogleDriveCard = React.lazy(() =>
    import("../components/-google-drive-card").then(m => ({ default: m.GoogleDriveCard }))
)

interface LibraryTabProps {
    control: Control<SettingsFormInput>
}

function ApiKeyCard({ name, description, connected, children }: { name: string; description: string; connected: boolean; children: React.ReactNode }) {
    return (
        <div className="bg-[var(--neutral-elev-2)] rounded-2xl p-4 sm:p-5 space-y-3.5 border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-shadow)]">
            <div className="flex items-center justify-between border-b border-[var(--neutral-separator)] pb-3">
                <div className="space-y-0.5">
                    <h3 className="text-xs font-bold text-on-surface">{name}</h3>
                    <p className="text-xs text-on-surface-variant leading-snug">{description}</p>
                </div>
                {connected ? (
                    <div className="flex items-center gap-1.5 bg-status-success/15 border border-status-success/25 px-2.5 py-0.5 rounded-full shrink-0 animate-fade-in font-bold text-xs text-status-success">
                        <span key="on" className="w-1.5 h-1.5 rounded-full bg-status-success shadow-[0_0_6px_hsl(var(--brand-success))] animate-success-pop" />
                        Conectado
                    </div>
                ) : (
                    <div className="flex items-center gap-1.5 bg-[var(--neutral-elev-3)] border border-[var(--neutral-separator)] px-2.5 py-0.5 rounded-full shrink-0 font-medium text-xs text-on-surface-variant">
                        <span className="w-1.5 h-1.5 rounded-full bg-on-surface-variant/40" />
                        Sin configurar
                    </div>
                )}
            </div>
            {children}
        </div>
    )
}

export const LibraryTab = React.memo(function LibraryTab({ control }: LibraryTabProps) {
    const { setValue, getValues } = useFormContext<SettingsFormInput>()
    const queryClient = useQueryClient()
    const { mutate: scanLibrary } = useScanLocalFiles()
    const { data: serverSettings } = useGetSettings()
    const [showFullPath, setShowFullPath] = useState<boolean>(() => {
        if (typeof window !== "undefined") {
            return localStorage.getItem("kamehouse-library-show-full-path") !== "false"
        }
        return true
    })
    const [includeTmdbInExport, setIncludeTmdbInExport] = useState(false)
    const [isExportingMetadata, setIsExportingMetadata] = useState(false)
    const [isImportingMetadata, setIsImportingMetadata] = useState(false)
    const metadataFileInputRef = React.useRef<HTMLInputElement>(null)

    const handleToggleFullPath = (checked: boolean) => {
        setShowFullPath(checked)
        if (typeof window !== "undefined") {
            localStorage.setItem("kamehouse-library-show-full-path", String(checked))
        }
    }

    const patchLibraryNow = React.useCallback(async (patch: Record<string, unknown>, revert: () => void) => {
        try {
            await buildApiQuery({
                endpoint: API_ENDPOINTS.SETTINGS.SaveSettings.endpoint,
                method: API_ENDPOINTS.SETTINGS.SaveSettings.methods[0] as "PATCH",
                data: { library: patch },
            })
            await queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.SETTINGS.GetSettings.key] })
        } catch (err) {
            revert()
            toast.error(errorText(err, "No se pudo aplicar el cambio"))
            throw err
        }
    }, [queryClient])

    // TMDB key con debounce: evita un PATCH por tecla; flush al desmontar.
    const pendingTmdbKey = React.useRef<string | null>(null)
    const tmdbPatchTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const flushTmdbKey = React.useCallback(() => {
        const value = pendingTmdbKey.current
        pendingTmdbKey.current = null
        if (value === null) return
        void patchLibraryNow({ tmdbApiKey: value }, () => {}).then(() =>
            toast.success(value ? "Clave de API aplicada" : "Clave de API eliminada")
        ).catch(() => {})
    }, [patchLibraryNow])

    React.useEffect(() => () => {
        if (tmdbPatchTimer.current) clearTimeout(tmdbPatchTimer.current)
        flushTmdbKey()
    }, [flushTmdbKey])

    // "Conectado" sale del servidor (devuelve la clave enmascarada), no de lo que se teclea.
    const tmdbConnected = !!serverSettings?.library?.tmdbApiKey

    type LibraryBoolField =
        | "library.autoScan"
        | "library.unifiedScan"
        | "library.refreshLibraryOnStart"
        | "library.scannerStrictStructure"
        | "library.disableLocalScanning"
        | "library.disableCloudSource"

    const applyLibraryToggle = (name: LibraryBoolField, value: boolean) => {
        const prev = getValues(name)
        setValue(name, value, { shouldDirty: false, shouldValidate: true })
        void patchLibraryNow({ [name.replace("library.", "")]: value }, () =>
            setValue(name, prev, { shouldDirty: false })
        ).then(() => {
            if (name !== "library.disableLocalScanning" && name !== "library.disableCloudSource") return
            void queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key] })
            void queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key] })
            void queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.MEDIA_SOURCE.GetAnimeEntrySource.key] })
        }, () => {})
    }

    const localDisconnected = Boolean(useWatch({ control, name: "library.disableLocalScanning" }))
    const cloudPaused = Boolean(useWatch({ control, name: "library.disableCloudSource" }))

    const triggerLibraryScan = () => {
        scanLibrary({ mode: "fast", skipLockedFiles: false, skipIgnoredFiles: false })
    }

    const handleExportMetadata = async () => {
        if (isExportingMetadata) return
        setIsExportingMetadata(true)
        try {
            await downloadMetadataBundle({ includeTmdbKey: includeTmdbInExport })
            toast.success("Metadatos exportados", {
                description: "Archivo kamehouse-metadatos.kamehouse listo para compartir.",
            })
        } catch (err) {
            toast.error(errorText(err, "No se pudieron exportar los metadatos"))
        } finally {
            setIsExportingMetadata(false)
        }
    }

    const handleImportMetadataChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        e.target.value = ""
        if (!file || isImportingMetadata) return
        setIsImportingMetadata(true)
        try {
            const outcome = await importBundleFromFile(file)
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key] }),
                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key] }),
                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.SETTINGS.GetSettings.key] }),
                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.STATUS.GetStatus.key] }),
            ])
            if (outcome.kind === "metadata-bundle") {
                toast.success("Metadatos importados", {
                    description: `${outcome.result.media} series/películas, ${outcome.result.episodes} episodios y ${outcome.result.skipTimes} tiempos de salto.`,
                })
            } else {
                toast.success("Acceso a Google Drive cargado", {
                    description: `Carpeta «${outcome.result.folderName || "Google Drive"}» configurada.`,
                })
            }
        } catch (err) {
            toast.error(errorText(err, "No se pudieron importar los metadatos"))
        } finally {
            setIsImportingMetadata(false)
        }
    }

    return (
        <div className="w-full space-y-4 sm:space-y-5 animate-in fade-in duration-base pb-4 sm:pb-8">

            {/* ═══════════════════════════════════════════════════════════════════
                1. ESCÁNER, COBERTURA EN VIVO Y AUTOMATIZACIÓN
               ═══════════════════════════════════════════════════════════════════ */}
            <SectionBar
                variant="content"
                id="library-scanner"
                label="Escáner y cobertura del catálogo"
                description="Supervisa el escaneo en vivo, la cobertura de sagas y las reglas automáticas del escáner."
                icon={IconStatusZap}
                collapsible
                defaultOpen={true}
            >
                <div>
                    <React.Suspense
                        fallback={
                            <div className="p-4 rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] flex items-center justify-center gap-2">
                                <IconUiSpinner className="w-4 h-4 animate-spin text-brand-accent" />
                                <span className="text-xs text-on-surface-variant">Cargando el escáner…</span>
                            </div>
                        }
                    >
                        <DragonBallScannerLive />
                    </React.Suspense>
                </div>

                {/* Subgrupo: Automatización y reglas del escáner */}
                <div id="scanner-automation" className="pt-3">
                    <SettingsSubgroupHeader
                        title="Automatización y reglas del escáner"
                        description="Disparadores automáticos y estructura esperada al leer carpetas de medios."
                    />
                    <Controller
                        control={control}
                        name="library.autoScan"
                        render={({ field }) => (
                            <OsToggle
                                label="Escanear al detectar cambios"
                                description="Detecta archivos añadidos, modificados o eliminados en tiempo real y actualiza la colección."
                                checked={!!field.value}
                                onChange={(v) => applyLibraryToggle("library.autoScan", v)}
                            />
                        )}
                    />
                    <Controller
                        control={control}
                        name="library.refreshLibraryOnStart"
                        render={({ field }) => (
                            <OsToggle
                                label="Escanear al iniciar KameHouse"
                                description="Realiza una revisión rápida del almacenamiento al iniciar la aplicación. Se aplica desde el próximo inicio."
                                checked={!!field.value}
                                onChange={(v) => applyLibraryToggle("library.refreshLibraryOnStart", v)}
                            />
                        )}
                    />
                    <Controller
                        control={control}
                        name="library.unifiedScan"
                        render={({ field }) => (
                            <OsToggle
                                label="Escaneo unificado de medios"
                                description="Escanea series y películas de forma conjunta y completa en vez de escaneos parciales por carpeta."
                                checked={!!field.value}
                                onChange={(v) => applyLibraryToggle("library.unifiedScan", v)}
                            />
                        )}
                    />
                    <Controller
                        control={control}
                        name="library.scannerStrictStructure"
                        render={({ field }) => (
                            <OsToggle
                                label="Estructura estricta de carpetas"
                                description="Reconoce únicamente los archivos organizados bajo la jerarquía Serie, Temporada y Episodio."
                                checked={Boolean(field.value)}
                                onChange={(v) => applyLibraryToggle("library.scannerStrictStructure", v)}
                            />
                        )}
                    />
                </div>
            </SectionBar>

            {/* ═══════════════════════════════════════════════════════════════════
                2. DISCO LOCAL Y CARPETAS DE MEDIOS
               ═══════════════════════════════════════════════════════════════════ */}
            <SectionBar
                variant="content"
                id="library-sources"
                label="Disco local y carpetas"
                description="Almacenamiento en este equipo o red local y rutas donde guardas tus series y películas."
                icon={IconNavigationLayers}
                collapsible
                defaultOpen={true}
                badge={localDisconnected && cloudPaused ? (
                    <span className="text-xs px-2.5 py-0.5 rounded-full bg-status-warning/10 text-status-warning border border-status-warning/25 font-bold">
                        Sin orígenes
                    </span>
                ) : localDisconnected ? (
                    <span className="text-xs px-2.5 py-0.5 rounded-full bg-status-warning/10 text-status-warning border border-status-warning/25 font-bold">
                        Disco desconectado
                    </span>
                ) : undefined}
            >
                <div>
                    <Controller
                        control={control}
                        name="library.disableLocalScanning"
                        render={({ field }) => (
                            <OsToggle
                                label="Usar el disco local"
                                description="Al apagarlo no se escanea el disco y los archivos locales se ocultan de la biblioteca sin eliminarse del almacenamiento."
                                checked={!field.value}
                                onChange={(v) => applyLibraryToggle("library.disableLocalScanning", !v)}
                            />
                        )}
                    />
                    {localDisconnected && cloudPaused && (
                        <p className="px-4 py-2 text-xs text-status-warning font-semibold">
                            ⚠️ Con los dos orígenes apagados la biblioteca permanecerá vacía.
                        </p>
                    )}
                </div>

                {!localDisconnected && (
                    <div className="pt-3 space-y-4">
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="rounded-2xl border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] bg-[var(--neutral-elev-2)] shadow-[shadow:var(--double-bezel-shadow)]">
                                <Controller
                                    control={control}
                                    name="library.seriesPaths"
                                    render={({ field }) => (
                                        <PathList
                                            label="Series y anime"
                                            icon={IconNavigationTv}
                                            directories={field.value || []}
                                            showFullPath={showFullPath}
                                            onAdd={(newPath) => {
                                                const trimmed = newPath.trim()
                                                if (!trimmed || trimmed === ".") return
                                                if (trimmed.includes(",")) {
                                                    toast.error("No se admiten rutas con comas")
                                                    return
                                                }
                                                const current = field.value || []
                                                const other = getValues("library.moviePaths") || []
                                                const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
                                                if ([...current, ...other].some((p) => norm(p) === norm(trimmed))) {
                                                    toast.error("Esa ruta ya está en la biblioteca")
                                                    return
                                                }
                                                if (!current.includes(trimmed)) {
                                                    const next = [...current, trimmed]
                                                    setValue("library.seriesPaths", next, { shouldDirty: false, shouldValidate: true })
                                                    void patchLibraryNow({ seriesPaths: next }, () =>
                                                        setValue("library.seriesPaths", current, { shouldDirty: false })
                                                    ).then(() => triggerLibraryScan()).catch(() => {})
                                                }
                                            }}
                                            onRemove={(removedPath) => {
                                                const current = field.value || []
                                                const next = current.filter((p) => p !== removedPath)
                                                setValue("library.seriesPaths", next, { shouldDirty: false, shouldValidate: true })
                                                void patchLibraryNow({ seriesPaths: next }, () =>
                                                    setValue("library.seriesPaths", current, { shouldDirty: false })
                                                ).then(() => triggerLibraryScan()).catch(() => {})
                                            }}
                                            placeholder="Ej. D:\Media\Anime"
                                        />
                                    )}
                                />
                            </div>
                            <div className="rounded-2xl border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] bg-[var(--neutral-elev-2)] shadow-[shadow:var(--double-bezel-shadow)]">
                                <Controller
                                    control={control}
                                    name="library.moviePaths"
                                    render={({ field }) => (
                                        <PathList
                                            label="Películas y OVAs"
                                            icon={IconNavigationFilm}
                                            directories={field.value || []}
                                            showFullPath={showFullPath}
                                            onAdd={(newPath) => {
                                                const trimmed = newPath.trim()
                                                if (!trimmed || trimmed === ".") return
                                                if (trimmed.includes(",")) {
                                                    toast.error("No se admiten rutas con comas")
                                                    return
                                                }
                                                const current = field.value || []
                                                const other = getValues("library.seriesPaths") || []
                                                const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
                                                if ([...current, ...other].some((p) => norm(p) === norm(trimmed))) {
                                                    toast.error("Esa ruta ya está en la biblioteca")
                                                    return
                                                }
                                                if (!current.includes(trimmed)) {
                                                    const next = [...current, trimmed]
                                                    setValue("library.moviePaths", next, { shouldDirty: false, shouldValidate: true })
                                                    void patchLibraryNow({ moviePaths: next }, () =>
                                                        setValue("library.moviePaths", current, { shouldDirty: false })
                                                    ).then(() => triggerLibraryScan()).catch(() => {})
                                                }
                                            }}
                                            onRemove={(removedPath) => {
                                                const current = field.value || []
                                                const next = current.filter((p) => p !== removedPath)
                                                setValue("library.moviePaths", next, { shouldDirty: false, shouldValidate: true })
                                                void patchLibraryNow({ moviePaths: next }, () =>
                                                    setValue("library.moviePaths", current, { shouldDirty: false })
                                                ).then(() => triggerLibraryScan()).catch(() => {})
                                            }}
                                            placeholder="Ej. D:\Media\Movies"
                                        />
                                    )}
                                />
                            </div>
                        </div>

                        <div className="pt-2 border-t border-[var(--neutral-separator)]">
                            <OsToggle
                                label="Mostrar ruta completa en la lista"
                                badge="En este equipo"
                                description="Muestra la ruta absoluta del directorio en vez de únicamente el nombre de la carpeta."
                                checked={showFullPath}
                                onChange={handleToggleFullPath}
                            />
                        </div>
                    </div>
                )}
            </SectionBar>

            {/* ═══════════════════════════════════════════════════════════════════
                3. GOOGLE DRIVE Y ALMACENAMIENTO EN LA NUBE
               ═══════════════════════════════════════════════════════════════════ */}
            <React.Suspense
                fallback={
                    <div className="p-4 rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] flex items-center justify-center gap-2">
                        <IconUiSpinner className="w-4 h-4 animate-spin text-brand-accent" />
                        <span className="text-xs text-on-surface-variant">Cargando Google Drive…</span>
                    </div>
                }
            >
                <GoogleDriveCard
                    topControls={
                        <Controller
                            control={control}
                            name="library.disableCloudSource"
                            render={({ field }) => (
                                <OsToggle
                                    label="Usar Google Drive"
                                    description="Al apagarlo los archivos de Google Drive se ocultan de la biblioteca sin desconectar tu cuenta."
                                    checked={!field.value}
                                    onChange={(v) => applyLibraryToggle("library.disableCloudSource", !v)}
                                />
                            )}
                        />
                    }
                />
            </React.Suspense>

            {/* ═══════════════════════════════════════════════════════════════════
                4. METADATOS, TMDB Y COINCIDENCIA MANUAL
               ═══════════════════════════════════════════════════════════════════ */}
            <SectionBar
                variant="content"
                id="scanner-identification"
                label="Metadatos, TMDB y coincidencia manual"
                description="Proveedores para identificar series, clave de API de TMDB y vinculación manual de archivos."
                icon={IconStatusDatabase}
                collapsible
                defaultOpen={true}
            >
                {/* Subgrupo 1: Proveedor e idioma */}
                <div>
                    <SettingsSubgroupHeader
                        title="Proveedor e idioma de metadatos"
                        description="Fuente principal de fichas, pósters y sinopsis."
                    />
                    <Controller
                        control={control}
                        name="library.scannerProvider"
                        render={({ field }) => (
                            <OsSelect
                                label="Proveedor de metadatos"
                                description="Fuente principal para identificar sagas, películas y títulos de episodios."
                                icon={IconStatusDatabase}
                                options={[
                                    { value: "anilist", label: "AniList", desc: "Banners HD y arte oficial", badge: "Recomendado" },
                                    { value: "jikan", label: "Jikan · MyAnimeList", desc: "Sagas canónicas y ranking", badge: "MAL" },
                                    { value: "tmdb", label: "TMDB", desc: "The Movie Database", badge: "TMDB" },
                                ]}
                                value={field.value || "anilist"}
                                onChange={(val) => {
                                    const prev = field.value
                                    setValue("library.scannerProvider", val, { shouldDirty: false, shouldValidate: true })
                                    void patchLibraryNow({ scannerProvider: val }, () =>
                                        setValue("library.scannerProvider", prev, { shouldDirty: false })
                                    ).then(() => toast.success("Proveedor aplicado")).catch(() => {})
                                }}
                            />
                        )}
                    />
                    <Controller
                        control={control}
                        name="library.tmdbLanguage"
                        render={({ field }) => (
                            <OsSelect
                                label="Idioma de los metadatos"
                                description="Idioma de sinopsis, títulos de episodios y pósters. Al cambiarlo se renueva la caché de metadatos."
                                icon={IconUiTag}
                                options={[
                                    { value: "es-MX", label: "Español latino", desc: "Sinopsis y títulos doblados", badge: "ES-MX" },
                                    { value: "es-ES", label: "Español de España", desc: "Castellano peninsular", badge: "ES-ES" },
                                    { value: "en-US", label: "Inglés", desc: "Títulos oficiales en inglés", badge: "EN-US" },
                                    { value: "ja-JP", label: "Japonés", desc: "Kanji y romaji oficiales", badge: "JA-JP" },
                                ]}
                                value={field.value || "es-MX"}
                                onChange={(val) => {
                                    const prev = field.value
                                    setValue("library.tmdbLanguage", val, { shouldDirty: false, shouldValidate: true })
                                    void (async () => {
                                        if (prev && prev !== val) {
                                            try {
                                                await buildApiQuery({
                                                    endpoint: API_ENDPOINTS.METADATA.ClearMetadataCache.endpoint,
                                                    method: API_ENDPOINTS.METADATA.ClearMetadataCache.methods[0] as "DELETE",
                                                })
                                                toast.success("Se borró la caché de metadatos para el nuevo idioma")
                                            } catch {}
                                        }
                                        await patchLibraryNow({ tmdbLanguage: val }, () =>
                                            setValue("library.tmdbLanguage", prev, { shouldDirty: false })
                                        ).catch(() => {})
                                    })()
                                }}
                            />
                        )}
                    />
                </div>

                {/* Subgrupo 2: Clave de API de TMDB */}
                <div id="api-providers" className="pt-3 space-y-2">
                    <SettingsSubgroupHeader
                        title="Integración con The Movie Database (TMDB)"
                        description="Clave de API para descargar carátulas, sinopsis y usar el buscador de coincidencia manual."
                    />
                    <ApiKeyCard
                        name="The Movie Database (TMDB)"
                        description="Permite descargar pósters, sinopsis y fechas de emisión automáticamente."
                        connected={tmdbConnected}
                    >
                        <Controller
                            control={control}
                            name="library.tmdbApiKey"
                            render={({ field }) => (
                                <SecretField
                                    label="Clave de API de TMDB (v3)"
                                    value={field.value || ""}
                                    onChange={(v) => {
                                        setValue("library.tmdbApiKey", v, { shouldDirty: false, shouldValidate: true })
                                        pendingTmdbKey.current = v
                                        if (tmdbPatchTimer.current) clearTimeout(tmdbPatchTimer.current)
                                        tmdbPatchTimer.current = setTimeout(flushTmdbKey, 800)
                                    }}
                                    placeholder="Pega tu clave de API de TMDB"
                                />
                            )}
                        />
                    </ApiKeyCard>
                </div>

                {/* Subgrupo 3: Exportar e importar metadatos */}
                <div id="metadata-bundles" className="pt-3 space-y-2">
                    <SettingsSubgroupHeader
                        title="Exportar e importar metadatos"
                        description="Comparte fichas, sinopsis, portadas, tiempos de salto y rellenos en un archivo aparte (.kamehouse) sin incluir tu sesión ni tu progreso."
                    />
                    <div className="bg-[var(--neutral-elev-2)] rounded-2xl p-4 sm:p-5 space-y-3.5 border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-shadow)]">
                        {tmdbConnected && (
                            <OsToggle
                                label="Incluir clave de API de TMDB"
                                description="Actívalo solo si quieres que el archivo exportado también configure tu clave de TMDB en el otro equipo."
                                checked={includeTmdbInExport}
                                onChange={setIncludeTmdbInExport}
                            />
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                            <input
                                ref={metadataFileInputRef}
                                type="file"
                                accept=".kamehouse,.json,application/json"
                                onChange={handleImportMetadataChange}
                                className="hidden"
                            />
                            <Button
                                intent="secondary"
                                size="sm"
                                onClick={() => void handleExportMetadata()}
                                loading={isExportingMetadata}
                                leftIcon={<Download className="w-3.5 h-3.5" />}
                                iconSpacing="0.375rem"
                            >
                                Exportar metadatos
                            </Button>
                            <Button
                                intent="outline"
                                size="sm"
                                onClick={() => metadataFileInputRef.current?.click()}
                                loading={isImportingMetadata}
                                leftIcon={<Upload className="w-3.5 h-3.5" />}
                                iconSpacing="0.375rem"
                            >
                                Importar metadatos
                            </Button>
                        </div>
                    </div>
                </div>

                {/* Subgrupo 4: Coincidencia manual */}
                <div className="pt-3 space-y-2">
                    <SettingsSubgroupHeader
                        title="Coincidencia manual"
                        description="Busca en TMDB y asigna títulos a archivos que el escáner no pudo identificar automáticamente."
                    />
                    <React.Suspense
                        fallback={
                            <div className="p-4 rounded-2xl bg-[var(--neutral-elev-2)] border border-[var(--neutral-separator)] flex items-center justify-center gap-2">
                                <IconUiSpinner className="w-4 h-4 animate-spin text-brand-accent" />
                                <span className="text-xs text-on-surface-variant">Cargando la coincidencia manual…</span>
                            </div>
                        }
                    >
                        <TmdbMatchManual embedded />
                    </React.Suspense>
                </div>
            </SectionBar>

        </div>
    )
})
