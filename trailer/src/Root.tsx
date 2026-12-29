import React from 'react';
import { Composition } from 'remotion';
import { Trailer, TOTAL } from './Trailer';
import { Punchy, PUNCHY_TOTAL } from './Punchy';
import { Calm, CALM_TOTAL } from './Calm';
export const Root: React.FC = () => (
  <>
    <Composition id="Trailer" component={Trailer} durationInFrames={TOTAL} fps={30} width={1920} height={1080} />
    <Composition id="Punchy" component={Punchy} durationInFrames={PUNCHY_TOTAL} fps={30} width={1920} height={1080} />
    <Composition id="Calm" component={Calm} durationInFrames={CALM_TOTAL} fps={30} width={1920} height={1080} />
  </>
);
