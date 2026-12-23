import { Button } from "@/components/ui/button"
import { IconUiDownload, IconStatusFile } from "@/components/ui/icons"
import { useBackupDatabase, useDownloadDatabaseBackup } from "@/api/hooks/system.hooks"
import { useDownloadDiagnosticsReport } from "@/api/hooks/diagnostics.hooks"
import { toast } from "sonner"

export function AdminHeaderActions() {
    const { mutate: backupDb, isPending: isBackingUp } = useBackupDatabase()
    const { download: downloadReport, isDownloading: isDownloadingReport } = useDownloadDiagnosticsReport()
    const { download: downloadBackup, isDownloading: isDownloadingBackup } = useDownloadDatabaseBackup()

    const handleBackup = () => {
        backupDb(undefined, {
            onSuccess: () => {
                toast.success("Respaldo creado")
                void downloadBackup()
            },
            onError: () => {
                toast.error("No se pudo crear el respaldo")
            }
        })
    }

    return (
        <div className="flex items-center gap-2.5 sm:gap-3 shrink-0 w-full sm:w-auto flex-wrap">
            <Button
                intent="outline"
                size="sm"
                onClick={handleBackup}
                disabled={isBackingUp || isDownloadingBackup}
                loading={isBackingUp || isDownloadingBackup}
                leftIcon={<IconUiDownload size={15} strokeWidth={2.5} />}
                className="flex-1 sm:flex-initial"
            >
                {isBackingUp ? "Creando…" : isDownloadingBackup ? "Descargando…" : "Respaldo"}
            </Button>
            <Button
                intent="outline"
                size="sm"
                onClick={downloadReport}
                disabled={isDownloadingReport}
                loading={isDownloadingReport}
                leftIcon={<IconStatusFile size={15} strokeWidth={2.5} />}
                className="flex-1 sm:flex-initial"
            >
                {isDownloadingReport ? "Descargando…" : "Diagnóstico"}
            </Button>
        </div>
    )
}
