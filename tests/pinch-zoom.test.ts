/** Pinch zoom maths (src/app/pinch-zoom.ts). */
import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, NO_ZOOM, clampZoom, clipInsets, pinchZoom } from '../src/app/pinch-zoom';

const box = { width: 400, height: 300 };

describe('pinchZoom', () => {
  it('spreading the fingers to twice as far apart doubles the size, around the spot between them', () => {
    const z = pinchZoom(NO_ZOOM, { d: 100, mx: 200, my: 150 }, { d: 200, mx: 200, my: 150 }, box);
    expect(z).toEqual({ scale: 2, x: -200, y: -150 });
    // The spot that was under the fingers (200, 150) is still there.
    expect(z.x + z.scale * 200).toBe(200);
    expect(z.y + z.scale * 150).toBe(150);
  });

  it('zooming in at a corner keeps that corner in place', () => {
    expect(pinchZoom(NO_ZOOM, { d: 100, mx: 0, my: 0 }, { d: 300, mx: 0, my: 0 }, box)).toEqual({ scale: 3, x: 0, y: 0 });
  });

  it('stays between the usual size and the largest zoom', () => {
    expect(pinchZoom(NO_ZOOM, { d: 100, mx: 200, my: 150 }, { d: 20, mx: 200, my: 150 }, box)).toEqual(NO_ZOOM);
    expect(pinchZoom(NO_ZOOM, { d: 100, mx: 200, my: 150 }, { d: 5000, mx: 200, my: 150 }, box).scale).toBe(MAX_ZOOM);
    // Pinching back in from a zoom returns to the usual size.
    const zoomed = { scale: 2, x: -200, y: -150 };
    expect(pinchZoom(zoomed, { d: 200, mx: 200, my: 150 }, { d: 100, mx: 200, my: 150 }, box)).toEqual(NO_ZOOM);
  });

  it('moving both fingers moves the zoomed picture, but not past its edges', () => {
    const zoomed = { scale: 2, x: -200, y: -150 };
    expect(pinchZoom(zoomed, { d: 100, mx: 200, my: 150 }, { d: 100, mx: 250, my: 120 }, box)).toEqual({ scale: 2, x: -150, y: -180 });
    expect(pinchZoom(zoomed, { d: 100, mx: 200, my: 150 }, { d: 100, mx: 900, my: -900 }, box)).toEqual({ scale: 2, x: 0, y: -300 });
  });

  it('copes with two fingers on the same spot', () => {
    expect(pinchZoom(NO_ZOOM, { d: 0, mx: 10, my: 10 }, { d: 0, mx: 10, my: 10 }, box)).toEqual(NO_ZOOM);
  });
});

describe('clampZoom', () => {
  it('keeps the picture over its whole box when the box changes size', () => {
    expect(clampZoom({ scale: 2, x: -390, y: 10 }, { width: 300, height: 300 })).toEqual({ scale: 2, x: -300, y: 0 });
  });
});

describe('clipInsets', () => {
  it('cuts the zoomed element down to its usual box', () => {
    // Showing (100..300, 75..225) of the element, twice as big, fills the 400 x 300 box.
    expect(clipInsets({ scale: 2, x: -200, y: -150 }, box)).toEqual({ top: 75, right: 100, bottom: 75, left: 100 });
    expect(clipInsets({ scale: 2, x: 0, y: -300 }, box)).toEqual({ top: 150, right: 200, bottom: 0, left: 0 });
  });
});
