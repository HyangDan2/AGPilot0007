import {clearThumbnails} from '../engine/image/thumbnails';
import {create} from 'zustand';
import {decodeEditorImage,useEditorStore} from './editorStore';
import {WorkspaceEntry,WorkspaceVideoMeta,isWorkspaceVideo} from '../engine/image/workspace';
import {DEFAULT_ADJUSTMENTS} from '../types/film';
import {defaultCurves} from '../types/curves';
import {normalizeCamera} from '../types/camera';
import {defaultColorMixer} from '../types/colorMixer';
import {DEFAULT_SHARPENING} from '../types/sharpening';
import {IDENTITY_GEOMETRY} from '../engine/contracts/geometry';
import {normalizeLocalAdjustments} from '../engine/contracts/localAdjustments';
import {normalizeLensBlur} from '../engine/contracts/lensBlur';
import {emptyMaskLayerState, normalizeMaskLayerState} from '../engine/contracts/maskLayers';
import {ensureSubjectMatteForRestoredLayers} from '../engine/optical/autoSubjectMatte';
import {normalizeGuidedUpright} from '../engine/contracts/guidedUpright';
import {clampSelection,clickSelection,createSelection,type ClickModifiers,type SelectionState} from '../poc/q04/selection';
import {createEditState} from '../poc/q04/editState';
import type {EditState} from '../poc/q04/types';
let generation=0;let decoding:AbortController|null=null;
/** Defaults for a photo that has no saved session yet (P1: never inherit the previous photo's edit). */
export function freshSession(){return{adjustments:{...DEFAULT_ADJUSTMENTS},activeFilmId:'FS-001' as const,activePresetId:null,curves:defaultCurves(),camera:normalizeCamera(),colorMixer:defaultColorMixer(),sharpening:{...DEFAULT_SHARPENING},geometry:IDENTITY_GEOMETRY,optical:null,guidedUpright:normalizeGuidedUpright({guides:[]}),localAdjustments:normalizeLocalAdjustments(undefined),lensBlur:normalizeLensBlur({}),maskLayers:emptyMaskLayerState()};}
type Session=Pick<ReturnType<typeof useEditorStore.getState>,'sharpening'|'history'|'historyIndex'|'canUndo'|'canRedo'|'adjustments'|'camera'|'curves'|'colorMixer'|'activeFilmId'|'activePresetId'|'geometry'|'optical'|'guidedUpright'|'localAdjustments'|'lensBlur'|'maskLayers'|'zoom'|'pan'>;
const sessions=new Map<string,Session>();let historyKeys:string[]=[];
function session():Session{const s=useEditorStore.getState();return{sharpening:s.sharpening,history:s.history,historyIndex:s.historyIndex,canUndo:s.canUndo,canRedo:s.canRedo,adjustments:s.adjustments,camera:s.camera,curves:s.curves,colorMixer:s.colorMixer,activeFilmId:s.activeFilmId,activePresetId:s.activePresetId,geometry:s.geometry,optical:s.optical,guidedUpright:s.guidedUpright,localAdjustments:s.localAdjustments,lensBlur:s.lensBlur,maskLayers:s.maskLayers,zoom:s.zoom,pan:s.pan};}
interface WorkspaceState{entries:WorkspaceEntry[];name:string;activeId:string|null;activeVideoId:string|null;standaloneVideo:WorkspaceEntry|null;collapsed:boolean;height:number;scroll:number;sort:'name'|'reverse';loading:boolean;scanning:boolean;error:string;selection:SelectionState;setEntries:(entries:WorkspaceEntry[],name:string)=>void;append:(entries:WorkspaceEntry[])=>void;openPhoto:(id:string)=>Promise<boolean>;openVideo:(id:string)=>boolean;openVideoFile:(file:File)=>boolean;closeVideo:()=>void;setVideoMeta:(id:string,meta:WorkspaceVideoMeta)=>void;select:(id:string)=>Promise<void>;clickThumbnail:(id:string,mods?:ClickModifiers)=>void;toggleSelection:(id:string)=>void;selectAllPhotos:()=>void;clearSelection:()=>void;savedEditState:(id:string)=>EditState|null;updateSession:(id:string,edit:EditState)=>void;close:()=>void;}
export const useWorkspaceStore=create<WorkspaceState>((set,get)=>({entries:[],name:'',activeId:null,activeVideoId:null,standaloneVideo:null,collapsed:false,height:144,scroll:0,sort:'name',loading:false,scanning:false,error:'',selection:createSelection([]),
 setEntries:(entries,name)=>{generation++;decoding?.abort();sessions.clear();historyKeys=[];clearThumbnails();set({entries,name,activeId:null,activeVideoId:null,standaloneVideo:null,collapsed:false,scroll:0,sort:'name',error:'',loading:false,selection:createSelection([])});},
 append:entries=>{const next=[...get().entries,...entries];set({entries:next,selection:clampSelection(get().selection,next.map(entry=>entry.id))});},
 openPhoto:async id=>{const entry=get().entries.find(e=>e.id===id);if(!entry||entry.kind==='video')return false;const request=++generation;decoding?.abort();const controller=new AbortController();decoding=controller;const old=get().activeId;if(old&&useEditorStore.getState().image?.workspaceKey===old){sessions.set(old,session());historyKeys=historyKeys.filter(key=>key!==old);historyKeys.push(old);if(historyKeys.length>50){const key=historyKeys.shift()!,saved=sessions.get(key)!;sessions.set(key,{...saved,history:[saved.history[saved.historyIndex]],historyIndex:0,canUndo:false,canRedo:false});}}set({loading:true,error:''});
  try{const file=await entry.getFile();if(controller.signal.aborted)throw new DOMException('Cancelled','AbortError');const loaded=await decodeEditorImage(file,controller.signal);const image=loaded.image;if(request!==generation){URL.revokeObjectURL(image.sourceUrl);return false;}image.workspaceKey=id;const saved=sessions.get(id);set({activeId:id,activeVideoId:null});if(!saved)useEditorStore.setState(freshSession());useEditorStore.getState().setImage(image,loaded.rawSource);if(saved)useEditorStore.setState({...saved,mixerTool:'none',mixerVisualize:false});set({loading:false});{
  // FIX-05 — reopening a photo restores its mask layers. A Subject/Background
  // source needs its matte: the per-photo result cache answers without
  // inference, and only a photo with no cached matte runs the model once.
  const restored=useEditorStore.getState().maskLayers;
  if(restored.layers.some(layer=>layer.sources.some(source=>source.type==='subject'||source.type==='background')))void ensureSubjectMatteForRestoredLayers();
}return true;}
  catch(error){if(request===generation)set({loading:false,error:`${entry.name}: 사진을 열 수 없습니다. ${String(error)}`});return false;}
 },
 /** Video mode is UI-only: the photo editor session stays untouched behind the overlay. */
 openVideo:id=>{const entry=get().entries.find(e=>e.id===id);if(entry?.kind!=='video')return false;set({activeVideoId:id,standaloneVideo:null,error:''});return true;},
 /** A video picked/dropped by itself (Header, Home, Viewport): no workspace scan, no photo session reset. */
 openVideoFile:file=>{if(!isWorkspaceVideo(file.name))return false;const entry:WorkspaceEntry={id:`standalone:${file.name}:${Date.now()}`,name:file.name,path:file.name,kind:'video',video:{durationSec:null,width:null,height:null},getFile:async()=>file};set({standaloneVideo:entry,activeVideoId:entry.id,error:''});return true;},
 closeVideo:()=>{if(get().activeVideoId)set({activeVideoId:null,standaloneVideo:null});},
 setVideoMeta:(id,meta)=>{const state=get();if(state.standaloneVideo?.id===id){const current=state.standaloneVideo.video!;if(current.durationSec===meta.durationSec&&current.width===meta.width&&current.height===meta.height)return;set({standaloneVideo:{...state.standaloneVideo,video:{...current,...meta}}});return;}const entry=state.entries.find(e=>e.id===id);if(entry?.kind!=='video')return;const current=entry.video!;if(current.durationSec===meta.durationSec&&current.width===meta.width&&current.height===meta.height)return;const entries=state.entries.map(item=>item.id===id&&item.kind==='video'?{...item,video:{...item.video!, ...meta}}:item);set({entries});},
 select:async id=>{const entry=get().entries.find(e=>e.id===id);if(!entry)return;if(entry.kind==='video'){if(get().openVideo(id))set({selection:createSelection([id])});return;}if(await get().openPhoto(id))set({selection:createSelection([id])});},
 clickThumbnail:(id,mods)=>{const state=get();const entry=state.entries.find(e=>e.id===id);const next=clickSelection(state.selection,state.entries.map(entry=>entry.id),id,mods);set({selection:next});if(!entry)return;if(entry.kind==='video'){if(next.active===id)get().openVideo(id);return;}if(state.activeVideoId)set({activeVideoId:null});if(next.active&&next.active!==state.activeId){const target=next.active;void get().openPhoto(target).then(opened=>{if(!opened&&get().selection.active===target)set({selection:state.selection});});}},
 toggleSelection:id=>{const state=get();const next=clickSelection(state.selection,state.entries.map(entry=>entry.id),id,{toggle:true});const active=state.selection.active&&next.ids.includes(state.selection.active)?state.selection.active:next.active;set({selection:{...next,active}});},
 selectAllPhotos:()=>{const ids=get().entries.filter(entry=>entry.kind!=='video').map(entry=>entry.id);if(!ids.length)return;set({selection:createSelection(ids)});},
 clearSelection:()=>{if(!get().selection.ids.length)return;set({selection:createSelection([])});},
 savedEditState:id=>{const saved=sessions.get(id);return saved?createEditState(saved):null;},
 updateSession:(id,edit)=>{if(get().entries.find(entry=>entry.id===id)?.kind==='video')return;const saved=sessions.get(id);sessions.set(id,saved?{...saved,...edit}:{...edit,maskLayers:normalizeMaskLayerState(undefined),guidedUpright:normalizeGuidedUpright({guides:[]}),lensBlur:normalizeLensBlur({}),history:[{sharpening:edit.sharpening,colorMixer:edit.colorMixer,curves:edit.curves,camera:edit.camera,adjustments:edit.adjustments,activeFilmId:edit.activeFilmId,activePresetId:edit.activePresetId,geometry:edit.geometry,optical:edit.optical,localAdjustments:edit.localAdjustments,lensBlur:normalizeLensBlur({}),maskLayers:normalizeMaskLayerState(undefined)}],historyIndex:0,canUndo:false,canRedo:false,zoom:1,pan:{x:0,y:0}});},
 close:()=>{generation++;decoding?.abort();sessions.clear();historyKeys=[];clearThumbnails();set({entries:[],name:'',activeId:null,activeVideoId:null,loading:false,scanning:false,error:'',selection:createSelection([])});}
}));
useEditorStore.subscribe((state,previous)=>{if(state.image!==previous.image&&!state.image?.workspaceKey)useWorkspaceStore.getState().close();});
