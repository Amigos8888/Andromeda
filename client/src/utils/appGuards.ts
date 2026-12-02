let guardsInstalled = false;

/**
 * Устанавливает глобальные защитные перехватчики окна приложения:
 * 1. Полностью убирает стандартное браузерное контекстное меню («Назад», «Обновить», «Печать» и т.д.)
 *    на всех пустых областях и элементах интерфейса (компоненты чата открывают своё кастомное меню).
 * 2. В production-сборке блокирует хоткеи перезагрузки страницы (F5, Ctrl+R, Ctrl+Shift+R, Cmd+R)
 *    на любой раскладке клавиатуры (EN/RU), чтобы исключить случайный разрыв активного звонка.
 */
export function installGlobalAppGuards(): void {
  if (guardsInstalled || typeof window === "undefined") return;
  guardsInstalled = true;

  window.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });

  if (import.meta.env.PROD) {
    window.addEventListener(
      "keydown",
      (event) => {
        const keyLower = event.key.toLowerCase();
        const isF5 = event.key === "F5" || event.code === "F5";
        const isReloadCombo =
          (event.ctrlKey || event.metaKey) &&
          (keyLower === "r" || event.code === "KeyR");

        if (isF5 || isReloadCombo) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      { capture: true }
    );
  }
}
