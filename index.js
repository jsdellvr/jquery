/*
 * Universal camera module loader.
 *
 * One script tag on a recognized check-in camera page selects and loads the
 * reviewed module that matches the page:
 *
 *   - V1: window.Webcam with a callable Webcam.attach and a #my_camera element.
 *   - V2: otherwise, a #cam_video element and a callable window.save_photo.
 *
 * V1 wins when both signatures exist. When neither is recognized the loader
 * does nothing and the local photo page is preserved. The module URL is
 * resolved against the exact currentScript src, so a @main or pinned-commit
 * loader loads the module from the same ref. At most one module is ever
 * loaded, no matter how many times the tag is included.
 *
 * This loader performs no console output, no fetch/XHR requests and no camera
 * access, and it never touches the page's local photo logic. Its only network
 * load is the single selected module script it appends.
 */
(function () {
  'use strict';

  var w = typeof window !== 'undefined' ? window : null;
  var d = w ? w.document : null;
  if (!d) return;

  if (w.__peCameraLoaderLoaded) return;

  var current = d.currentScript;
  var loaderSrc = current && typeof current.src === 'string' ? current.src : '';
  if (!loaderSrc) return;

  var moduleName = null;
  var webcam = w.Webcam;
  if (
    webcam &&
    typeof webcam.attach === 'function' &&
    d.getElementById('my_camera')
  ) {
    moduleName = 'v1.js';
  } else if (
    d.getElementById('cam_video') &&
    typeof w.save_photo === 'function'
  ) {
    moduleName = 'v2.js';
  }
  if (!moduleName) return;

  w.__peCameraLoaderLoaded = true;

  var script = d.createElement('script');
  script.src = new URL(moduleName, loaderSrc).href;
  script.async = false;
  var parent = d.head || d.body || d.documentElement;
  parent.appendChild(script);
})();
