import * as React from "react"

const loadRandomPlayDialog = () => import("./random-play-dialog")

const LazyRandomPlayDialog = React.lazy(() =>
    loadRandomPlayDialog().then((m) => ({ default: m.RandomPlayDialog })),
)

export function preloadRandomPlayDialog() {
    void loadRandomPlayDialog()
}

export function RandomPlayButton() {
    const [showPicker, setShowPicker] = React.useState(false)
    const [hasOpened, setHasOpened] = React.useState(false)
    const [openEpoch, setOpenEpoch] = React.useState(0)

    const closePicker = React.useCallback(() => {
        setShowPicker(false)
    }, [])

    const openPicker = React.useCallback(() => {
        setHasOpened(true)
        setShowPicker(true)
        setOpenEpoch((n) => n + 1)
    }, [])

    React.useEffect(() => {
        const handleOpenPicker = () => {
            openPicker()
        }

        window.addEventListener("open-random-picker", handleOpenPicker)
        return () => {
            window.removeEventListener("open-random-picker", handleOpenPicker)
        }
    }, [openPicker])

    React.useEffect(() => {
        if (!showPicker) return
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                closePicker()
            }
        }
        window.addEventListener("keydown", handleKeyDown)
        return () => window.removeEventListener("keydown", handleKeyDown)
    }, [showPicker, closePicker])

    if (!hasOpened) return null

    return (
        <React.Suspense fallback={null}>
            <LazyRandomPlayDialog open={showPicker} openEpoch={openEpoch} onClose={closePicker} />
        </React.Suspense>
    )
}
