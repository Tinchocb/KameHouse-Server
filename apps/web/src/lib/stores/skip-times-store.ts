import { create } from "zustand"
import { persist } from "zustand/middleware"
import { subscribeWithSelector } from "zustand/middleware"
import { devtools } from "zustand/middleware"
import { isValidOpeningWindow } from "@/components/video/skip-windows"

interface SkipTimesState {
    seriesSkipTimes: Record<string, { opStart?: number; opEnd?: number; edOffset?: number; edEnd?: number; edDuration?: number }>
    saveSeriesSkipTimes: (key: string | number, opStart?: number, opEnd?: number, edOffset?: number, edEnd?: number, edDuration?: number) => void
}

export const useSkipTimesStore = create<SkipTimesState>()(
    devtools(
        subscribeWithSelector(
            persist(
                (set) => ({
                    seriesSkipTimes: {},
                    saveSeriesSkipTimes: (key, opStart, opEnd, edOffset, edEnd, edDuration) =>
                        set(state => {
                            const entry: { opStart?: number; opEnd?: number; edOffset?: number; edEnd?: number; edDuration?: number } = {}
                            const hasValidOp =
                                typeof opStart === "number" &&
                                typeof opEnd === "number" &&
                                isValidOpeningWindow({ startTime: opStart, endTime: opEnd, source: "propagated" })
                            if (hasValidOp) {
                                entry.opStart = opStart
                                entry.opEnd = opEnd
                            }
                            if (edOffset !== undefined) entry.edOffset = edOffset
                            if (edEnd !== undefined) entry.edEnd = edEnd
                            if (edDuration !== undefined) entry.edDuration = edDuration
                            if (Object.keys(entry).length === 0) {
                                return state
                            }
                            return {
                                seriesSkipTimes: {
                                    ...state.seriesSkipTimes,
                                    [String(key)]: entry,
                                },
                            }
                        }),
                }),
                {
                    name: "kamehouse-skip-times",
                    version: 5,
                    migrate: (persistedState: unknown, version: number) => {
                        if (version < 5) {
                            return { seriesSkipTimes: {} } as SkipTimesState
                        }
                        return persistedState as SkipTimesState
                    },
                }
            )
        )
    )
)
