// The shared voice records live in interfaces.ts; these names stay importable from here for the engine modules that use them.
export { finalKey, samplesToMs, bytesPerFrame } from './interfaces.ts';
export type { FinalId, PCMFormat, SampleRange, SourceFinal, SourceKind, SourceRef, VoiceLane } from './interfaces.ts';
