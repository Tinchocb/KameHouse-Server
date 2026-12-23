"use client"

import * as React from "react"
import { Popover } from "@/components/ui/popover"

interface QuickActionsPopoverProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    onOpenAutoFocus: (event: Event) => void
    anchorRef: React.RefObject<HTMLElement | null>
    children: React.ReactNode
}

export function QuickActionsPopover({
    open,
    onOpenChange,
    onOpenAutoFocus,
    anchorRef,
    children,
}: QuickActionsPopoverProps) {
    return (
        <Popover
            open={open}
            onOpenChange={onOpenChange}
            modal={false}
            align="end"
            aria-label="Acciones rápidas"
            className="floating-nav-quick-menu w-60 max-w-[calc(100vw-2rem)] p-1.5"
            onOpenAutoFocus={onOpenAutoFocus}
            anchorRef={anchorRef}
        >
            {children}
        </Popover>
    )
}
