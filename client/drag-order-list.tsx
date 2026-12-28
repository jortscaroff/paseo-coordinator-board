import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanResponder, Platform, Text, View, type PointerEvent as ViewPointerEvent, type ViewStyle } from "react-native";
import { completeDragOrder, moveItem, nearestOrderIndex, sameOrder } from "./candidate-order";

type Position = { y: number; height: number };
type WebRow = { getBoundingClientRect?: () => { top: number; height: number } };
type Drag<T> = { original: T[]; key: string; startCenter: number; centers: number[]; version: number; reordered: boolean };
type Props<T> = {
  items: readonly T[];
  itemKey: (item: T) => string;
  version: number;
  disabled: boolean;
  handleColor: string;
  accentColor: string;
  onDragStateChange: (dragging: boolean) => void;
  onReorder: (items: T[]) => void;
  renderItem: (item: T, index: number, handle: ReactNode, dragging: boolean) => ReactNode;
};

export function DragOrderList<T>({ items, itemKey, version, disabled, handleColor, accentColor, onDragStateChange, onReorder, renderItem }: Props<T>) {
  const positions = useRef(new Map<string, Position>());
  const rowNodes = useRef(new Map<string, WebRow>());
  const drag = useRef<Drag<T> | null>(null);
  const order = useRef<T[]>([...items]);
  const disabledNow = useRef(disabled);
  const [draft, setDraft] = useState<T[] | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const shown = draft ?? items;
  disabledNow.current = disabled;

  function cancel() {
    drag.current = null;
    order.current = [...items];
    setDraft(null);
    setActiveKey(null);
    onDragStateChange(false);
  }

  function stale(current: Drag<T>) {
    return current.version !== version || !sameOrder(current.original, items, itemKey);
  }

  useEffect(() => {
    if (drag.current && (disabled || stale(drag.current))) cancel();
  }, [disabled, version, items, itemKey]);

  function start(index: number) {
    if (disabledNow.current || drag.current || items.length < 2) return;
    const current = [...items];
    const keys = current.map(itemKey);
    const centers = keys.map(key => {
      if (Platform.OS === "web") {
        const rect = rowNodes.current.get(key)?.getBoundingClientRect?.();
        return rect ? rect.top + rect.height / 2 : Number.NaN;
      }
      const position = positions.current.get(key);
      return position ? position.y + position.height / 2 : Number.NaN;
    });
    if (centers.some(center => !Number.isFinite(center))) return;
    drag.current = { original: current, key: keys[index], startCenter: centers[index], centers, version, reordered: false };
    order.current = current;
    setDraft(current);
    setActiveKey(keys[index]);
    onDragStateChange(true);
  }

  function move(deltaY: number) {
    const currentDrag = drag.current;
    if (!currentDrag) return;
    if (disabledNow.current) { cancel(); return; }
    if (!currentDrag.reordered && Math.abs(deltaY) < 6) return;
    const target = nearestOrderIndex(currentDrag.centers, currentDrag.startCenter + deltaY);
    if (target < 0) return;
    const from = order.current.findIndex(item => itemKey(item) === currentDrag.key);
    const to = target;
    if (from < 0 || to < 0 || from === to) return;
    const next = moveItem(order.current, from, to);
    order.current = next;
    currentDrag.reordered = true;
    setDraft(next);
  }

  function finish(cancelled = false) {
    const currentDrag = drag.current;
    if (!currentDrag) return;
    const completed = completeDragOrder(currentDrag.original, order.current, itemKey, {
      disabled: disabledNow.current || stale(currentDrag), cancelled,
    });
    cancel();
    if (completed) onReorder(completed);
  }

  return <View style={{ gap: 0 }}>
    {shown.map((item, index) => {
      const key = itemKey(item);
      const handle = shown.length > 1 ? <DragHandle key={key + "-drag"} disabled={disabled} active={activeKey === key} color={handleColor}
        onStart={() => start(index)} onMove={move} onFinish={() => finish()} onCancel={() => finish(true)} /> : null;
      return <View key={key} ref={node => {
        if (node) rowNodes.current.set(key, node as unknown as WebRow);
        else rowNodes.current.delete(key);
      }} onLayout={event => positions.current.set(key, {
        y: event.nativeEvent.layout.y, height: event.nativeEvent.layout.height,
      })} style={activeKey === key ? { borderLeftWidth: 2, borderLeftColor: accentColor } : undefined}>
        {renderItem(item, index, handle, activeKey === key)}
      </View>;
    })}
  </View>;
}

function DragHandle({ disabled, active, color, onStart, onMove, onFinish, onCancel }: {
  disabled: boolean; active: boolean; color: string; onStart: () => void; onMove: (deltaY: number) => void; onFinish: () => void; onCancel: () => void;
}) {
  const callbacks = useRef({ disabled, onStart, onMove, onFinish, onCancel });
  callbacks.current = { disabled, onStart, onMove, onFinish, onCancel };
  const removeWebListeners = useRef<(() => void) | null>(null);
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => !callbacks.current.disabled,
    onMoveShouldSetPanResponder: (_event, gesture) => !callbacks.current.disabled && Math.abs(gesture.dy) > 6,
    onPanResponderGrant: () => callbacks.current.onStart(),
    onPanResponderMove: (_event, gesture) => callbacks.current.onMove(gesture.dy),
    onPanResponderRelease: () => callbacks.current.onFinish(),
    onPanResponderTerminate: () => callbacks.current.onCancel(),
    onPanResponderTerminationRequest: () => true,
  }), []);
  function cancelWebPointer() {
    if (!removeWebListeners.current) return;
    removeWebListeners.current();
    removeWebListeners.current = null;
    callbacks.current.onCancel();
  }
  useEffect(() => cancelWebPointer, [disabled]);
  function pointerDown(event: ViewPointerEvent) {
    if (Platform.OS !== "web" || disabled || typeof document === "undefined" || removeWebListeners.current) return;
    if (!event.nativeEvent.isPrimary || (event.nativeEvent.pointerType === "mouse" && event.nativeEvent.button !== 0)) return;
    event.preventDefault();
    const pointerId = event.nativeEvent.pointerId;
    const startY = event.nativeEvent.clientY;
    callbacks.current.onStart();
    const remove = () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onCancel, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.defaultView?.removeEventListener("blur", cancelWebPointer);
    };
    const onMove = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      if (pointer.pointerType === "mouse" && pointer.buttons === 0) return cancelWebPointer();
      pointer.preventDefault();
      callbacks.current.onMove(pointer.clientY - startY);
    };
    const onUp = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      remove();
      removeWebListeners.current = null;
      callbacks.current.onFinish();
    };
    const onCancel = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      cancelWebPointer();
    };
    const onKeyDown = (keyboard: KeyboardEvent) => {
      if (keyboard.key !== "Escape") return;
      keyboard.preventDefault();
      keyboard.stopPropagation();
      cancelWebPointer();
    };
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onCancel, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.defaultView?.addEventListener("blur", cancelWebPointer);
    removeWebListeners.current = remove;
  }
  const style = { minWidth: 32, minHeight: 32, alignItems: "center" as const, justifyContent: "center" as const,
    borderRadius: 6, ...(Platform.OS === "web" ? { cursor: active ? "grabbing" : "grab", userSelect: "none", touchAction: "none" } : {}) } as ViewStyle;
  return <View {...(Platform.OS === "web" ? { onPointerDown: pointerDown } : responder.panHandlers)} accessible={false} accessibilityElementsHidden importantForAccessibility="no"
    style={style}>
    <Text accessible={false} style={{ color, fontSize: 18, lineHeight: 20 }}>⠿</Text>
  </View>;
}
