import {it,expect,beforeEach} from 'vitest';
import {useWorkspaceStore as ws} from '../src/stores/workspaceStore';

const video=(name:string)=>new File(['clip'],name,{type:'video/mp4'});

beforeEach(()=>{ws.getState().close();});

it('opens a dropped or picked video without replacing the photo workspace',()=>{
  const photo={id:'p0',name:'photo-0.png',path:'photo-0.png',getFile:async()=>new File(['x'],'photo-0.png')};
  ws.getState().setEntries([photo],'Folder');
  expect(ws.getState().openVideoFile(video('clip.mp4'))).toBe(true);
  const state=ws.getState();
  expect(state.activeVideoId).toMatch(/^standalone:clip\.mp4:/);
  expect(state.standaloneVideo?.name).toBe('clip.mp4');
  expect(state.entries).toHaveLength(1);
  expect(state.name).toBe('Folder');
  expect(state.selection.ids).toEqual([]);
});

it('routes every supported container and rejects photos',()=>{
  for(const name of ['a.mp4','b.webm','c.mov','d.M4V']){expect(ws.getState().openVideoFile(video(name))).toBe(true);}
  expect(ws.getState().openVideoFile(new File(['x'],'photo.jpg',{type:'image/jpeg'}))).toBe(false);
});

it('keeps metadata and clears the standalone entry on close',()=>{
  ws.getState().openVideoFile(video('clip.mp4'));
  const id=ws.getState().activeVideoId!;
  ws.getState().setVideoMeta(id,{durationSec:3,width:640,height:360});
  expect(ws.getState().standaloneVideo?.video).toEqual({durationSec:3,width:640,height:360});
  ws.getState().closeVideo();
  expect(ws.getState().activeVideoId).toBeNull();
  expect(ws.getState().standaloneVideo).toBeNull();
});

it('workspace video selection supersedes a standalone video',()=>{
  ws.getState().openVideoFile(video('clip.mp4'));
  ws.getState().setEntries([{id:'v1',name:'movie.mp4',path:'movie.mp4',kind:'video',video:{durationSec:null,width:null,height:null},getFile:async()=>video('movie.mp4')}],'Videos');
  expect(ws.getState().openVideo('v1')).toBe(true);
  expect(ws.getState().activeVideoId).toBe('v1');
  expect(ws.getState().standaloneVideo).toBeNull();
});