type Handler<T> = (id: string, value: T) => void
type Unlisten = () => void

/** One host subscription per event per window. The public catch-all listener
 * stays available for activity and previews; panel dispatch is keyed by ID. */
export function createPtyEventRouter<T>(
  listen: (receive: Handler<T>) => Unlisten,
  onError: (error: unknown) => void,
) {
  const global = new Set<Handler<T>>()
  const terminals = new Map<string, Set<Handler<T>>>()
  const workers = new Map<string, Set<Handler<T>>>()
  let stop: Unlisten | undefined

  function deliver(group: Set<Handler<T>> | undefined, id: string, value: T) {
    if (!group?.size) return
    // A callback may close its panel or register a new one mid-event.
    for (const handler of Array.from(group)) {
      if (!group.has(handler)) continue
      try { handler(id, value) } catch (error) { onError(error) }
    }
  }

  function start() {
    if (stop) return
    let live = true
    const unlisten = listen((id, value) => {
      // Tauri registration is async. An old handler may still be attached
      // briefly during a StrictMode remount or a rapid close and reopen.
      if (!live) return
      deliver(terminals.get(id), id, value)
      if (workers.size) {
        const separator = id.indexOf('__w__')
        if (separator >= 0) deliver(workers.get(id.slice(0, separator)), id, value)
      }
      deliver(global, id, value)
    })
    stop = () => { live = false; unlisten() }
  }

  function subscribe(handler: Handler<T>, map?: Map<string, Set<Handler<T>>>, id = ''): Unlisten {
    const group = map ? map.get(id) ?? new Set<Handler<T>>() : global
    if (map) map.set(id, group)
    // Give two subscriptions of the same callback independent lifetimes.
    const entry: Handler<T> = (source, value) => handler(source, value)
    group.add(entry)
    start()
    return () => {
      if (!group.delete(entry)) return
      if (!group.size) map?.delete(id)
      if (!terminals.size && !workers.size && !global.size) {
        stop?.()
        stop = undefined
      }
    }
  }

  return {
    all: (handler: Handler<T>) => subscribe(handler),
    terminal: (id: string, handler: (value: T) => void) =>
      subscribe((_, value) => handler(value), terminals, id),
    worker: (panelId: string, handler: Handler<T>) => subscribe(handler, workers, panelId),
  }
}
