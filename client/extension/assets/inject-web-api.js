/* eslint-disable no-console */

/**
 * Multi-Platform Publish Extension - Injected Web API
 *
 * This script is injected into web pages and exposes the $pluginSyncer global object
 * for third-party pages to interact with the extension.
 *
 * Communication uses MessageChannel: content script transfers a port via postMessage,
 * all subsequent messages flow through the dedicated port. When the content script is
 * destroyed (extension disabled / updated / unloaded), the port closes automatically
 * — no heartbeat or timer needed.
 *
 * All public API methods return a Promise. Connection errors carry a `.code` property
 * from $pluginSyncer.ErrorCode for programmatic handling.
 */

;(function () {
  'use strict'

  // Clean up previous instance if re-injected
  if (window.$pluginSyncer && typeof window.$pluginSyncer._cleanup === 'function') {
    window.$pluginSyncer._cleanup()
  }

  const VERSION = '1.2.1'
  const CHANNEL_INIT_SOURCE = 'plugin-syncer-channel-init'

  // ─── Error codes ────────────────────────────────────────────

  const ErrorCode = Object.freeze({
    NOT_CONNECTED: 'NOT_CONNECTED',
    DISCONNECTED: 'DISCONNECTED',
    INVALID_PARAMS: 'INVALID_PARAMS',
    INTERNAL_ERROR: 'INTERNAL_ERROR',
  })

  function createError(message, code) {
    const err = new Error(message)
    err.code = code
    return err
  }

  // ─── State ──────────────────────────────────────────────────

  /** @type {MessagePort | null} */
  let port = null
  let connected = false

  /** pending call callbacks: eventID -> { resolve, reject } */
  const pendingCalls = new Map()
  let eventCounter = 0

  /** registered status handler for syncArticle progress */
  let _syncStatusHandler = null

  /** registered disconnect listeners */
  const disconnectListeners = new Set()

  // ─── Utilities ──────────────────────────────────────────────

  function generateEventId() {
    return `evt_${Date.now()}_${++eventCounter}`
  }

  // ─── Port message handling ──────────────────────────────────

  function onPortMessage(event) {
    const msg = event.data
    if (!msg || typeof msg !== 'object')
      return

    // Response to a pending call
    if (msg.callReturn && msg.eventID) {
      const entry = pendingCalls.get(msg.eventID)
      if (entry) {
        pendingCalls.delete(msg.eventID)
        if (msg.error) {
          entry.reject(createError(msg.error, msg.errorCode || ErrorCode.INTERNAL_ERROR))
        }
        else {
          entry.resolve(msg.data)
        }
      }
      return
    }

    // Extension explicitly says it's going away
    if (msg.method === 'EXTENSION_INVALIDATED') {
      teardown()
      return
    }

    // syncUpdate progress
    if (msg.method === 'syncUpdate' && _syncStatusHandler) {
      _syncStatusHandler(msg.task)
    }
  }

  function teardown() {
    if (!connected && !port)
      return
    connected = false

    if (port) {
      try {
        port.close()
      }
      catch { /* already closed */ }
      port = null
    }

    // Reject all pending calls with DISCONNECTED
    pendingCalls.forEach((entry) => {
      entry.reject(createError('Extension disconnected', ErrorCode.DISCONNECTED))
    })
    pendingCalls.clear()
    _syncStatusHandler = null

    // Notify disconnect listeners
    disconnectListeners.forEach((fn) => {
      try {
        fn()
      }
      catch { /* ignore */ }
    })

    // Remove $pluginSyncer from window so consumers know the extension is gone
    try {
      delete window.$pluginSyncer
    }
    catch { /* non-configurable in edge cases */ }

    // Stop listening for new channel offers
    window.removeEventListener('message', onChannelInit)
  }

  // ─── Channel initialization ─────────────────────────────────

  function onChannelInit(event) {
    if (
      !event.data
      || event.data.source !== CHANNEL_INIT_SOURCE
      || !event.ports
      || !event.ports[0]
    ) {
      return
    }

    // If we already have a port (re-injection), clean up old one
    if (port) {
      try {
        port.close()
      }
      catch { /* ignore */ }
    }
    pendingCalls.forEach((entry) => {
      entry.reject(createError('Extension reconnected — old calls discarded', ErrorCode.DISCONNECTED))
    })
    pendingCalls.clear()

    port = event.ports[0]
    connected = true

    port.onmessage = onPortMessage
    port.onmessageerror = function () {
      teardown()
    }

    console.log(`$pluginSyncer: connected MessageChannel`)

    // Re-expose $pluginSyncer in case it was deleted on a previous disconnect
    if (!window.$pluginSyncer) {
      exposeGlobal()
    }
  }

  window.addEventListener('message', onChannelInit)

  // ─── Core send ──────────────────────────────────────────────

  function ensureConnected() {
    if (!connected || !port) {
      return createError('Extension not connected', ErrorCode.NOT_CONNECTED)
    }
    return null
  }

  function sendCall(method, data) {
    return new Promise((resolve, reject) => {
      const connErr = ensureConnected()
      if (connErr) {
        reject(connErr)
        return
      }
      const eventId = generateEventId()
      pendingCalls.set(eventId, { resolve, reject })

      try {
        port.postMessage(Object.assign({ method, eventID: eventId }, data || {}))
      }
      catch {
        pendingCalls.delete(eventId)
        teardown()
        reject(createError('Extension disconnected', ErrorCode.DISCONNECTED))
      }
    })
  }

  // ─── Public API methods ─────────────────────────────────────

  function getPlatforms(options) {
    const forceRefresh = typeof options === 'boolean' ? options : !!(options && options.forceRefresh)
    return sendCall('getPlatforms', { forceRefresh })
  }

  function syncArticle(platformIds, articleData) {
    const connErr = ensureConnected()
    if (connErr)
      return Promise.reject(connErr)

    if (!Array.isArray(platformIds) || platformIds.length === 0 || !articleData || typeof articleData !== 'object') {
      return Promise.reject(
        createError('syncArticle requires platformIds and articleData', ErrorCode.INVALID_PARAMS),
      )
    }

    return sendCall('syncArticle', { platformIds, article: articleData })
  }

  function openSyncPanel(articleData) {
    return sendCall('openSyncPanel', { article: articleData })
  }

  // function onDisconnect(fn) {
  //   if (typeof fn === 'function')
  //     disconnectListeners.add(fn)
  // }

  // function offDisconnect(fn) {
  //   disconnectListeners.delete(fn)
  // }

  // ─── Cleanup (for re-injection) ─────────────────────────────

  // function cleanup() {
  //   teardown()
  // }

  // ─── Expose global ──────────────────────────────────────────

  function exposeGlobal() {
    const api = {
      version: VERSION,
      get connected() { return connected },

      // ErrorCode,

      getPlatforms,
      syncArticle,
      openSyncPanel,

      // onDisconnect,
      // offDisconnect,

      // _cleanup: cleanup,
    }

    Object.defineProperty(window, '$pluginSyncer', {
      value: api,
      writable: false,
      configurable: true,
      enumerable: true,
    })
  }

  exposeGlobal()

  console.log(`$pluginSyncer API ready (v${VERSION}), waiting for channel…`)
})()
