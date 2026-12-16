import { useEffect, useState } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { isTauri } from "../../lib/api";

export function isWindowsTauri(): boolean {
  return isTauri && typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const show = isWindowsTauri();

  useEffect(() => {
    if (!show) return;
    let disposed = false;

    const syncMax = async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const max = await getCurrentWindow().isMaximized();
        if (!disposed) setMaximized(max);
      } catch {
        // ignore if window handle unavailable
      }
    };

    void syncMax();
    window.addEventListener("resize", syncMax);
    return () => {
      disposed = true;
      window.removeEventListener("resize", syncMax);
    };
  }, [show]);

  if (!show) return null;

  async function handleMinimize() {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().minimize();
    } catch {
      // ignore
    }
  }

  async function handleToggleMaximize() {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      await win.toggleMaximize();
      setMaximized(await win.isMaximized());
    } catch {
      // ignore
    }
  }

  async function handleClose() {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().close();
    } catch {
      // ignore
    }
  }

  return (
    <div className="ot-win-controls" aria-label="窗口控制">
      <button
        type="button"
        className="ot-win-btn"
        title="最小化"
        aria-label="最小化窗口"
        onClick={() => void handleMinimize()}
      >
        <Minus size={14} strokeWidth={1.8} />
      </button>
      <button
        type="button"
        className="ot-win-btn"
        title={maximized ? "向下还原" : "最大化"}
        aria-label={maximized ? "还原窗口" : "最大化窗口"}
        onClick={() => void handleToggleMaximize()}
      >
        {maximized ? <Copy size={12} strokeWidth={1.8} /> : <Square size={12} strokeWidth={1.8} />}
      </button>
      <button
        type="button"
        className="ot-win-btn ot-win-btn-close"
        title="关闭"
        aria-label="关闭窗口"
        onClick={() => void handleClose()}
      >
        <X size={15} strokeWidth={1.8} />
      </button>
    </div>
  );
}
