import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WSEvents } from "@/lib/server/ws-events"
import { useScannerStore } from "@/lib/stores/scanner-store"
import { WebsocketProvider } from "./websocket-provider"

const mocks = vi.hoisted(() => ({
    onBridgeRender: vi.fn(),
    statusData: { version: "1.0.0" },
}))

vi.mock("@/api/client/use-api-websocket-url", () => ({
    useApiWebSocketUrl: () => "ws://localhost:43211/api/v1/ws-provider-test",
}))

vi.mock("@/api/hooks/settings.hooks", () => ({
    useGetStatus: () => {
        mocks.onBridgeRender()
        return { data: mocks.statusData }
    },
}))

class FakeSocket {
    static instances: FakeSocket[] = []
    readyState = 1
    onopen: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: ((ev: unknown) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    constructor(public url: string) {
        FakeSocket.instances.push(this)
    }
    send() {}
    close() {}
}

describe("WebsocketProvider", () => {
    beforeEach(() => {
        mocks.onBridgeRender.mockReset()
        FakeSocket.instances = []
        useScannerStore.setState({
            isScanning: false,
            scanProgress: 0,
            currentScanningFile: "",
            statusMessage: "",
            events: [],
            pruneCount: 0,
            lastFinish: null,
            startedAt: null,
            finishedAt: null,
            filesCurrent: 0,
            filesTotal: 0,
            error: null,
        })
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
        FakeSocket.instances = []
    })

    it("procesa una ráfaga de 20 mensajes SCAN_PROGRESS sin re-renderizar WebsocketBridge ni hijos", async () => {
        vi.stubGlobal("WebSocket", FakeSocket)
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        })
        const onChildRender = vi.fn()
        function Child() {
            onChildRender()
            return <div data-testid="ws-child" />
        }

        render(
            <QueryClientProvider client={queryClient}>
                <WebsocketProvider>
                    <Child />
                </WebsocketProvider>
            </QueryClientProvider>,
        )

        await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0))
        const socket = FakeSocket.instances.at(-1)
        expect(socket).toBeDefined()

        const bridgeRendersBefore = mocks.onBridgeRender.mock.calls.length
        const childRendersBefore = onChildRender.mock.calls.length

        await act(async () => {
            for (let i = 1; i <= 20; i++) {
                socket?.onmessage?.({
                    data: JSON.stringify({
                        type: WSEvents.SCAN_PROGRESS,
                        payload: i * 5,
                    }),
                })
            }
        })

        expect(mocks.onBridgeRender.mock.calls.length - bridgeRendersBefore).toBe(0)
        expect(onChildRender.mock.calls.length - childRendersBefore).toBe(0)

        await waitFor(() => {
            expect(useScannerStore.getState().isScanning).toBe(true)
            expect(useScannerStore.getState().scanProgress).toBe(100)
        })
    })
})
