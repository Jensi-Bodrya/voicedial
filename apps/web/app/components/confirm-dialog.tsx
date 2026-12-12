'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

// Browsers can silently block window.confirm (it returns false without showing anything),
// which made destructive buttons do nothing. This in-page dialog cannot be blocked.
type Ask = { message: string; confirmLabel: string; resolve: (ok: boolean) => void };
type Confirm = (message: string, confirmLabel?: string) => Promise<boolean>;

const ConfirmContext = createContext<Confirm | null>(null);

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  const confirm = useCallback<Confirm>(
    (message, confirmLabel = 'Confirm') =>
      new Promise((resolve) => setAsk({ message, confirmLabel, resolve })),
    [],
  );

  useEffect(() => {
    if (ask && !dialog.current?.open) dialog.current?.showModal();
  }, [ask]);

  function answer(ok: boolean) {
    ask?.resolve(ok);
    setAsk(null);
    if (dialog.current?.open) dialog.current.close();
  }

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <dialog
        ref={dialog}
        className="confirm-dialog"
        onCancel={(e) => {
          e.preventDefault();
          answer(false);
        }}
        onClick={(e) => {
          if (e.target === dialog.current) answer(false);
        }}
      >
        {ask && (
          <>
            <p>{ask.message}</p>
            <div className="action-row">
              <button className="btn secondary btn-small" type="button" onClick={() => answer(false)}>
                Cancel
              </button>
              <button className="btn btn-small" type="button" autoFocus onClick={() => answer(true)}>
                {ask.confirmLabel}
              </button>
            </div>
          </>
        )}
      </dialog>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error('useConfirm must be used inside ConfirmProvider');
  return confirm;
}
