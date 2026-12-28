import {applyTheme,useUIStore,SHARED_THEME_KEY} from './stores/uiStore';
import {useEditorStore} from './stores/editorStore';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import {installServiceWorkerUpdateHandover} from './pwa';
import {startObjectSolveWorker} from './engine/local/objectSelectionClient';
import {installSemanticSessionRelease,startSemanticSolveWorker} from './engine/local/semanticSolveClient';
import {installWindowMcpBridge} from './mcp/bridge';
import './index.css';

applyTheme(useUIStore.getState().theme);
installWindowMcpBridge();
installServiceWorkerUpdateHandover({
  shouldDeferReload: () => {
    const state = useEditorStore.getState();
    return state.currentView === 'editor' || state.image !== null;
  },
  onUpdatePending: (apply) => {
    useUIStore.getState().setSwUpdatePending(apply);
  },
});
// WO-HF-04.2.1 (FIX-04) — object cuts run off the main thread from here on.
startObjectSolveWorker();
// WO-HF-04.3 — scene labelling runs off the main thread too (24 MB graph, WASM).
startSemanticSolveWorker();
// WO-HF-05 (FIX-03) — a hidden phone tab hands the scene graph back.
installSemanticSessionRelease();

// Another HD2Lab surface changed the shared theme: follow it here.
window.addEventListener('storage',event=>{
  if(event.key!==SHARED_THEME_KEY)return;
  if(event.newValue==='light'||event.newValue==='dark')useUIStore.getState().setTheme(event.newValue);
});

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
