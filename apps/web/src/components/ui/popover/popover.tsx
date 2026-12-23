import * as PopoverPrimitive from "@radix-ui/react-popover"
import { cva } from "class-variance-authority"
import * as React from "react"
import { cn, defineStyleAnatomy } from "../core/styling"

/* -------------------------------------------------------------------------------------------------
 * Anatomy
 * -----------------------------------------------------------------------------------------------*/

const PopoverAnatomy = defineStyleAnatomy({
    root: cva([
        "UI-Popover__root",
        "z-popover w-72 rounded-xl border border-white/[0.08] bg-[var(--glass-bg)] backdrop-blur-overlay-md p-4 text-base shadow-elevation-4 outline-none",
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        "data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-[0.98] data-[state=open]:zoom-in-[0.98]",
        "data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2",
        "data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        // Crece discretamente desde el botón; cierre más rápido que la apertura.
        // La duración de abrir lleva prefijo: sin él, animate-in (150 ms) le gana por especificidad.
        "origin-[--radix-popover-content-transform-origin] ease-smooth-out data-[state=open]:duration-base data-[state=closed]:duration-quick",
        "motion-reduce:!animate-none",
    ]),
})

/* -------------------------------------------------------------------------------------------------
 * Popover
 * -----------------------------------------------------------------------------------------------*/

type PopoverProps =
    React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Root> &
    Omit<React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>, "asChild"> &
    (
        | {
              /**
               * The trigger element that opens the popover
               */
              trigger: React.ReactElement
              anchorRef?: undefined
          }
        | {
              trigger?: undefined
              /**
               * External anchor ref when the trigger remains mounted outside Popover
               */
              anchorRef: React.RefObject<HTMLElement | null>
          }
    )

export const Popover = React.forwardRef<HTMLDivElement, PopoverProps>((props, ref) => {
    const {
        trigger,
        anchorRef,
        // Root
        defaultOpen,
        open,
        onOpenChange,
        modal = true,
        // Content
        className,
        align = "center",
        sideOffset = 8,
        onOpenAutoFocus,
        onCloseAutoFocus,
        onInteractOutside,
        ...contentProps
    } = props

    return (
        <PopoverPrimitive.Root
            defaultOpen={defaultOpen}
            open={open}
            onOpenChange={onOpenChange}
            modal={modal}
        >
            {anchorRef ? (
                <PopoverPrimitive.Anchor
                    virtualRef={anchorRef as React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Anchor>["virtualRef"]}
                />
            ) : (
                <PopoverPrimitive.Trigger asChild>
                    {trigger}
                </PopoverPrimitive.Trigger>
            )}
            <PopoverPrimitive.Portal>
                <PopoverPrimitive.Content
                    data-liquid-surface="panel"
                    ref={ref}
                    align={align}
                    sideOffset={sideOffset}
                    className={cn(PopoverAnatomy.root(), className)}
                    onOpenAutoFocus={(e) => {
                        if (onOpenAutoFocus) {
                            onOpenAutoFocus(e)
                            return
                        }
                        e.preventDefault()
                    }}
                    onInteractOutside={(e) => {
                        if (anchorRef?.current && e.target instanceof Node && anchorRef.current.contains(e.target)) {
                            e.preventDefault()
                        }
                        onInteractOutside?.(e)
                    }}
                    onCloseAutoFocus={(e) => {
                        if (onCloseAutoFocus) {
                            onCloseAutoFocus(e)
                            return
                        }
                        if (anchorRef?.current) {
                            e.preventDefault()
                            anchorRef.current.focus()
                        }
                    }}
                    {...contentProps}
                />
            </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
    )
})

Popover.displayName = "Popover"

