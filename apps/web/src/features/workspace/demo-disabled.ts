import type { ReactNode } from 'react';
import type { Location } from '../../shared/location';
import type { Folder } from '../../folder';
import type { StorageCapacity } from './storage-usage';

// Production builds have no sample documents or simulated accounts.
type Sample = { id: string; title: string };
export const docs: Sample[] = [];
export const folders: {id:string; name:string; parent_id:string}[] = [];
export const sampleStorageCapacity: Record<string, StorageCapacity | undefined> = {};
export const locations = (): Location[] => [];
export const recentIds = (): string[] => [];
export const markRecent = (_id: string) => {};
export const originFor = (_doc: Sample) => '';
export const pathFor = (_doc: Sample): string[] => [];
export const runUploadDemo = async (_update: (percentage:number) => void) => {};
export const waitForPreview = async (_ms: number) => {};
export const AgentSelection = (_props: { ids:string[]; question:string }) => null;
export const AgentScopePreview = () => null;
export const LocationSettings = (_props: { personal:boolean; changed:()=>Promise<void> }) => null;
export const StoragePlugins = (_props: { onOpen:(id:string)=>void; onChange:()=>Promise<void> }) => null;
export const PersonalFiles = (_props: {
  initial:Folder; rootId:string; rootName:string; onFolder:(id:string)=>void;
  writable:boolean; connectionTrigger?:ReactNode;
}) => null;
