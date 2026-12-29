import React from 'react';
import { Composition } from 'remotion';
import { Trailer, TOTAL } from './Trailer';
export const Root: React.FC = () => <Composition id="Trailer" component={Trailer} durationInFrames={TOTAL} fps={30} width={1920} height={1080} />;
