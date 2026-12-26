// @ts-check
// Pixi's binding of the anchor machinery (src/core/anchors.js).
//
// EVERY node is a surface sample, keyed by its `renderPipeId` (or 'container' for the plain ones).
// The engine's share is then whatever all instances of a kind have in common (see makeSurface), so:
//   • Graphics' ~50 drawing methods are shared by every Graphics → subtracted (the original point);
//   • `class Hero extends Sprite` sits ABOVE the tail every plain Sprite shares → its own methods
//     and fields survive, and — critically — are no longer subtracted from every OTHER node too.
import { makeSurface, findAnchors as findAnchorsCore, anchorInfo, gameApi, namedRefs } from '../core/anchors.js';

export { anchorInfo, gameApi, namedRefs };

/** The Pixi engine surface, calibrated across every node of each display kind. @param {any} root */
export const makePixiSurface = (root) => makeSurface(root, (n) => n.renderPipeId || 'container');

/** Anchors in a Pixi tree. @param {any} root @param {(n:any)=>string|null} refOf */
export const findAnchors = (root, refOf, surface = makePixiSurface(root)) => findAnchorsCore(root, refOf, surface);
