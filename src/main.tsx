import {applyTheme,useUIStore,SHARED_THEME_KEY} from './stores/uiStore';
import {useEditorStore} from './stores/editorStore';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import {installServiceWorkerUpdateHandover} from './pwa';
import './index.css';

applyTheme(useUIStore.getState().theme);
installServiceWorkerUpdateHandover({
  shouldDeferReload: () => {
    const state = useEditorStore.getState();
    return state.currentView === 'editor' || state.image !== null;
  },
  onUpdatePending: (apply) => {
    useUIStore.getState().setSwUpdatePending(apply);
  },
});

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
