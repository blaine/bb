import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type {
  BbDesktopBrowserApi,
  BbDesktopBrowserControl,
  BbDesktopBrowserState,
  BbDesktopBrowserViewBounds,
} from "@bb/desktop-contract";
import { getDesktopBrowserApi } from "@/lib/bb-desktop";
import { useLatestRef } from "@bb/shared-ui/hooks/use-latest-ref";
import { observeSharedResize } from "@bb/shared-ui/lib/shared-resize-observer";
import { BROWSER_VIEW_BOUNDS_SYNC_EVENT } from "@/lib/browser-view-bounds-sync";
import { useIsBrowserDimmingModalOpen } from "@/hooks/useBrowserDimmingModal";
import {
  registerBrowserView,
  type BrowserViewVisibilityCoordinator,
} from "@/components/secondary-panel/browserViewVisibilityCoordinator";
import {
  EMPTY_BROWSER_VIEW_BOUNDS,
  browserViewBoundsEqual,
  isPanelLayoutTransition,
  readBrowserViewPlacement,
} from "./browserViewPlacement";
import { useBrowserViewMount } from "./browserViewMounts";

export interface BrowserViewOpenTabRequest {
  url: string;
}

export interface UseNativeBrowserViewArgs {
  viewId: string;
  ownerId: string;
  environmentId: string | null;
  initialUrl: string;
  canShow: boolean;
  canHandleBrowserCommands: boolean;
  shouldAttachExistingOnly: () => boolean;
  visibilityCoordinator: BrowserViewVisibilityCoordinator | null;
  onState: (state: BbDesktopBrowserState) => void;
  onOpenTab: ((request: BrowserViewOpenTabRequest) => void) | null;
}

export interface NativeBrowserView {
  desktopBrowser: BbDesktopBrowserApi | null;
  slotRef: RefObject<HTMLDivElement | null>;
  state: BbDesktopBrowserState | null;
  control: BbDesktopBrowserControl | null;
  currentUrl: string;
  setCurrentUrl: (url: string) => void;
  snapshotUrl: string | null;
  hasPage: boolean;
  pageLoadErrorText: string | null;
  isVisible: boolean;
  isDimmed: boolean;
  isOwner: boolean;
  claim: () => void;
}

interface AttachedBrowserViewIdentity {
  environmentId: string | null;
  generation: number;
  ownerId: string;
  viewId: string;
}

interface SyncPlacementArgs {
  force: boolean;
}

interface AttachedBrowserViewIdentityStore {
  subscribe: (listener: () => void) => () => void;
  get: () => AttachedBrowserViewIdentity | null;
  set: (identity: AttachedBrowserViewIdentity | null) => void;
}

interface BrowserControlState {
  tabId: string;
  threadId: string;
  control: BbDesktopBrowserControl | null;
}

function createAttachedBrowserViewIdentityStore(): AttachedBrowserViewIdentityStore {
  let identity: AttachedBrowserViewIdentity | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get() {
      return identity;
    },
    set(next) {
      identity = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

export function useNativeBrowserView({
  viewId,
  ownerId,
  environmentId,
  initialUrl,
  canShow,
  canHandleBrowserCommands,
  shouldAttachExistingOnly,
  visibilityCoordinator,
  onState,
  onOpenTab,
}: UseNativeBrowserViewArgs): NativeBrowserView {
  const desktopBrowser = useMemo<BbDesktopBrowserApi | null>(
    () => getDesktopBrowserApi(),
    [],
  );
  const { isOwner, generation, claim } = useBrowserViewMount(viewId);
  const slotRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<BbDesktopBrowserState | null>(null);
  const [controlState, setControlState] = useState<BrowserControlState>({
    tabId: viewId,
    threadId: ownerId,
    control: null,
  });
  let control = controlState.control;
  if (controlState.tabId !== viewId || controlState.threadId !== ownerId) {
    control = null;
    setControlState({ tabId: viewId, threadId: ownerId, control: null });
  }
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [attachedIdentityStore] = useState(
    createAttachedBrowserViewIdentityStore,
  );
  const attachedIdentity = useSyncExternalStore(
    attachedIdentityStore.subscribe,
    attachedIdentityStore.get,
  );
  const initialUrlRef = useRef(initialUrl);
  const shouldAttachExistingOnlyRef = useLatestRef(shouldAttachExistingOnly);
  const onStateRef = useLatestRef(onState);
  const onOpenTabRef = useLatestRef(onOpenTab);
  const hasOpenTabHandler = onOpenTab !== null;
  const lastSentBoundsRef = useRef<BbDesktopBrowserViewBounds | null>(null);
  const isShownRef = useRef(false);
  const isHostResizingRef = useRef(false);
  const lastStateUrlRef = useRef<string | null>(null);

  useEffect(() => {
    let current = true;
    let receivedEvent = false;
    const accept = (next: BrowserControlState) => {
      if (current && next.tabId === viewId && next.threadId === ownerId)
        setControlState({
          tabId: next.tabId,
          threadId: next.threadId,
          control: next.control,
        });
    };
    const unsubscribe = desktopBrowser?.onControl?.((next) => {
      if (next.tabId !== viewId || next.threadId !== ownerId) return;
      receivedEvent = true;
      accept(next);
    });
    void desktopBrowser
      ?.getControl?.(viewId)
      .then((next) => {
        if (next !== null && !receivedEvent) accept(next);
      })
      .catch(() => undefined);
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [desktopBrowser, ownerId, viewId]);

  const readBounds = useCallback(() => {
    const element = slotRef.current;
    if (element === null) {
      return null;
    }
    return readBrowserViewPlacement(element).bounds;
  }, []);

  const sendBounds = useCallback(
    (bounds: BbDesktopBrowserViewBounds) => {
      if (desktopBrowser === null) {
        return;
      }
      lastSentBoundsRef.current = bounds;
      desktopBrowser.setBounds({ tabId: viewId, bounds });
    },
    [desktopBrowser, viewId],
  );

  const syncPlacement = useCallback(
    ({ force }: SyncPlacementArgs) => {
      const bounds = readBounds();
      if (bounds === null) {
        return;
      }
      const lastSentBounds = lastSentBoundsRef.current;
      if (
        !force &&
        lastSentBounds !== null &&
        browserViewBoundsEqual({ a: lastSentBounds, b: bounds })
      ) {
        return;
      }
      sendBounds(bounds);
    },
    [readBounds, sendBounds],
  );

  const syncBounds = useCallback(() => {
    syncPlacement({ force: true });
  }, [syncPlacement]);

  const syncBoundsIfChanged = useCallback(() => {
    syncPlacement({ force: false });
  }, [syncPlacement]);

  const syncInitialBounds = useCallback(() => {
    const bounds = readBounds();
    lastSentBoundsRef.current = bounds;
    return bounds ?? EMPTY_BROWSER_VIEW_BOUNDS;
  }, [readBounds]);

  useEffect(() => {
    if (desktopBrowser === null || !isOwner) {
      return;
    }
    const initialBounds = syncInitialBounds();
    registerBrowserView({ environmentId, tabId: viewId, threadId: ownerId });
    const attachExistingOnly = shouldAttachExistingOnlyRef.current();
    desktopBrowser.attach({
      tabId: viewId,
      threadId: ownerId,
      ...(attachExistingOnly ? { existingOnly: true } : {}),
      url: initialUrlRef.current,
      bounds: initialBounds,
      visible: false,
    });
    attachedIdentityStore.set({ environmentId, generation, ownerId, viewId });
    const unsubscribeState = desktopBrowser.onState((nextState) => {
      if (nextState.tabId !== viewId) {
        return;
      }
      const lastStateUrl = lastStateUrlRef.current;
      lastStateUrlRef.current = nextState.url;
      if (lastStateUrl !== null && lastStateUrl !== nextState.url) {
        setSnapshotUrl(null);
      }
      setState(nextState);
      setCurrentUrl(nextState.url);
      onStateRef.current(nextState);
    });
    const markHostResizing = () => {
      isHostResizingRef.current = true;
    };
    window.addEventListener("resize", markHostResizing);
    const unsubscribeSnapshot = desktopBrowser.onSnapshot?.((snapshot) => {
      if (snapshot.tabId !== viewId) {
        return;
      }
      if (snapshot.dataUrl === null) {
        isHostResizingRef.current = false;
        setSnapshotUrl(null);
        return;
      }
      if (isShownRef.current && !isHostResizingRef.current) {
        return;
      }
      setSnapshotUrl(snapshot.dataUrl);
    });
    return () => {
      unsubscribeState();
      window.removeEventListener("resize", markHostResizing);
      unsubscribeSnapshot?.();
      visibilityCoordinator?.release(viewId);
      attachedIdentityStore.set(null);
    };
  }, [
    attachedIdentityStore,
    desktopBrowser,
    environmentId,
    generation,
    isOwner,
    onStateRef,
    ownerId,
    shouldAttachExistingOnlyRef,
    syncInitialBounds,
    viewId,
    visibilityCoordinator,
  ]);

  useEffect(() => {
    if (desktopBrowser === null || !hasOpenTabHandler || !isOwner) {
      return;
    }
    return desktopBrowser.onScopedOpenTab?.((request) => {
      if (request.tabId !== viewId) {
        return;
      }
      onOpenTabRef.current?.({ url: request.url });
    });
  }, [desktopBrowser, hasOpenTabHandler, isOwner, onOpenTabRef, viewId]);

  useEffect(() => {
    const element = slotRef.current;
    if (element === null || desktopBrowser === null || !isOwner) {
      return;
    }
    return observeSharedResize(element, {
      read: () => undefined,
      write: syncBoundsIfChanged,
    });
  }, [desktopBrowser, isOwner, syncBoundsIfChanged]);

  useEffect(() => {
    if (desktopBrowser === null || !isOwner) {
      return;
    }

    const syncAfterPanelLayoutTransition = (event: TransitionEvent) => {
      if (isPanelLayoutTransition(event.propertyName)) {
        syncBoundsIfChanged();
      }
    };

    window.addEventListener(
      BROWSER_VIEW_BOUNDS_SYNC_EVENT,
      syncBoundsIfChanged,
    );
    window.addEventListener("resize", syncBoundsIfChanged);
    document.addEventListener(
      "transitionend",
      syncAfterPanelLayoutTransition,
      true,
    );
    document.addEventListener(
      "transitioncancel",
      syncAfterPanelLayoutTransition,
      true,
    );
    return () => {
      window.removeEventListener(
        BROWSER_VIEW_BOUNDS_SYNC_EVENT,
        syncBoundsIfChanged,
      );
      window.removeEventListener("resize", syncBoundsIfChanged);
      document.removeEventListener(
        "transitionend",
        syncAfterPanelLayoutTransition,
        true,
      );
      document.removeEventListener(
        "transitioncancel",
        syncAfterPanelLayoutTransition,
        true,
      );
    };
  }, [desktopBrowser, isOwner, syncBoundsIfChanged]);

  const supportsNativePaneFocus =
    desktopBrowser?.focus !== undefined &&
    desktopBrowser.onFocus !== undefined &&
    desktopBrowser.setVisibleWithoutFocus !== undefined;
  const hasPage = currentUrl.length > 0;
  const pageLoadErrorText = hasPage ? (state?.errorText ?? null) : null;
  const isDimmed = useIsBrowserDimmingModalOpen();
  const isAttached =
    attachedIdentity !== null &&
    attachedIdentity.environmentId === environmentId &&
    attachedIdentity.generation === generation &&
    attachedIdentity.ownerId === ownerId &&
    attachedIdentity.viewId === viewId;
  const [isClipped, setIsClipped] = useState(false);
  const isDimmedRef = useLatestRef(isDimmed);
  const isClippedRef = useLatestRef(isClipped);
  const isPlacementTracked =
    isOwner &&
    desktopBrowser !== null &&
    canShow &&
    (canHandleBrowserCommands || supportsNativePaneFocus) &&
    hasPage &&
    pageLoadErrorText === null &&
    isAttached &&
    !isDimmed;
  const isVisible = isPlacementTracked && !isClipped;

  const checkPlacement = useCallback(() => {
    const element = slotRef.current;
    if (element === null) {
      return;
    }
    const placement = readBrowserViewPlacement(element);
    setIsClipped(placement.clipped);
    if (placement.clipped) {
      return;
    }
    const lastSentBounds = lastSentBoundsRef.current;
    if (
      lastSentBounds === null ||
      !browserViewBoundsEqual({ a: lastSentBounds, b: placement.bounds })
    ) {
      sendBounds(placement.bounds);
    }
  }, [sendBounds]);

  useEffect(() => {
    if (!isPlacementTracked) {
      return;
    }
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        checkPlacement();
      });
    };
    document.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    });
    document.addEventListener("transitionend", schedule, true);
    document.addEventListener("transitioncancel", schedule, true);
    document.addEventListener("animationend", schedule, true);
    document.addEventListener("animationcancel", schedule, true);
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      attributes: true,
      childList: true,
      subtree: true,
    });
    schedule();
    return () => {
      document.removeEventListener("scroll", schedule, { capture: true });
      document.removeEventListener("transitionend", schedule, true);
      document.removeEventListener("transitioncancel", schedule, true);
      document.removeEventListener("animationend", schedule, true);
      document.removeEventListener("animationcancel", schedule, true);
      observer.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [checkPlacement, isPlacementTracked]);

  useLayoutEffect(() => {
    if (visibilityCoordinator === null || !isOwner) {
      return;
    }
    if (!isVisible) {
      visibilityCoordinator.hide(viewId);
      return;
    }
    const element = slotRef.current;
    if (element !== null && readBrowserViewPlacement(element).clipped) {
      setIsClipped(true);
      return;
    }
    visibilityCoordinator.show(viewId, syncBounds, { focus: false });
    isShownRef.current = true;
    setSnapshotUrl(null);
    const latestIsDimmed = isDimmedRef;
    const latestIsClipped = isClippedRef;
    return () => {
      isShownRef.current = false;
      if (latestIsDimmed.current || latestIsClipped.current) {
        desktopBrowser?.captureSnapshot?.(viewId);
      } else {
        setSnapshotUrl(null);
      }
      visibilityCoordinator.hide(viewId);
    };
  }, [
    desktopBrowser,
    isClippedRef,
    isDimmedRef,
    isOwner,
    isVisible,
    syncBounds,
    viewId,
    visibilityCoordinator,
  ]);

  return {
    desktopBrowser,
    slotRef,
    state,
    control,
    currentUrl,
    setCurrentUrl,
    snapshotUrl,
    hasPage,
    pageLoadErrorText,
    isVisible,
    isDimmed,
    isOwner,
    claim,
  };
}
