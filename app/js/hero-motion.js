/* ===========================================================================
   hero motion
   the dashboard hero carries a small three dimensional scene: the Zenith mark
   and the Canton mark glide in, meet, and a thin light link joins them while
   small blocks travel from the Zenith side into Canton. it is decorative, so
   the canvas stays hidden from assistive tech and takes no pointer input.

   the scene is a separate component that loads three and its SVG loader on
   demand, never blocks the first paint, and keeps a static fallback in the
   markup for browsers without WebGL, very small devices and visitors who ask
   for reduced motion.
   =========================================================================== */

(function () {
  'use strict';

  var base = (document.currentScript && document.currentScript.src) || location.href;
  var VENDOR = {
    three: new URL('vendor/three.module.min.js', base).href,
    svg: new URL('vendor/SVGLoader.js', base).href,
  };
  var LOGOS = {
    zenith: new URL('../assets/logos/zenith-mark.svg', base).href,
    canton: new URL('../assets/logos/canton-mark.svg', base).href,
  };

  /* brand colours, kept in one place so the scene and the poster agree */
  var PALETTE = {
    zenith: 0x0e9384,
    zenithGlow: 0x3ff0d2,
    canton: 0xf0d089,
    cantonGlow: 0xffe6a8,
    link: 0xe6fff7,
  };

  var reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var instances = [];
  var queued = false;

  function weakDevice() {
    var cores = navigator.hardwareConcurrency || 4;
    var memory = navigator.deviceMemory || 4;
    return cores <= 2 || memory <= 1;
  }

  function hasWebGL() {
    if (window.WebGLRenderingContext == null) return false;
    try {
      var probe = document.createElement('canvas');
      return !!(probe.getContext('webgl2') || probe.getContext('webgl'));
    } catch (e) {
      return false;
    }
  }

  function easeOutCubic(v) {
    var p = 1 - v;
    return 1 - p * p * p;
  }

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  function smooth(a, b, v) {
    return clamp01((v - a) / (b - a));
  }

  function lerp(a, b, v) {
    return a + (b - a) * v;
  }

  /* ---------------------------------------------------------------- scene */

  function createScene(THREE, SVGLoader, host, canvas, svgText) {
    var renderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas: canvas,
        alpha: true,
        antialias: window.innerWidth >= 1024,
        powerPreference: 'high-performance',
      });
    } catch (e) {
      return null;
    }
    renderer.setClearAlpha(0);
    if ('outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
    if ('toneMapping' in renderer) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.02;
    }

    var scene = new THREE.Scene();
    var camera = new THREE.PerspectiveCamera(36, 1.6, 0.1, 60);
    var clock = new THREE.Clock();
    var disposables = [];

    function track(item) {
      disposables.push(item);
      return item;
    }

    /* ---------------------------------------------------------- soft assets */

    function radialCanvas(size, stops) {
      var off = document.createElement('canvas');
      off.width = size;
      off.height = size;
      var g = off.getContext('2d');
      if (!g) return null;
      var grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      stops.forEach(function (stop) {
        grad.addColorStop(stop[0], stop[1]);
      });
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
      return off;
    }

    var glowCanvas = radialCanvas(128, [
      [0, 'rgba(255,255,255,0.95)'],
      [0.32, 'rgba(255,255,255,0.42)'],
      [1, 'rgba(255,255,255,0)'],
    ]);
    var sprite = null;
    if (glowCanvas) {
      sprite = track(new THREE.CanvasTexture(glowCanvas));
      if ('colorSpace' in sprite) sprite.colorSpace = THREE.SRGBColorSpace;
    }

    function halo(color, scale, opacity) {
      if (!sprite) return null;
      var mat = track(new THREE.SpriteMaterial({
        map: sprite,
        color: color,
        transparent: true,
        opacity: opacity,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }));
      var s = new THREE.Sprite(mat);
      s.scale.set(scale, scale, 1);
      return s;
    }

    /* a painted studio backdrop feeds the reflections, which is what makes the
       metal faces read as polished instead of flat */
    function environment() {
      var off = document.createElement('canvas');
      off.width = 512;
      off.height = 256;
      var g = off.getContext('2d');
      if (!g) return null;
      var sky = g.createLinearGradient(0, 0, 512, 256);
      sky.addColorStop(0, '#1d5d67');
      sky.addColorStop(0.36, '#0d2f3a');
      sky.addColorStop(0.68, '#101226');
      sky.addColorStop(1, '#2b1f0d');
      g.fillStyle = sky;
      g.fillRect(0, 0, 512, 256);
      /* crisp light boxes are what make polished gem faces read as crystal:
         every bevel catches a hard-edged streak instead of a smudge */
      var boxes = [
        [12, 0, 86, 256, 'rgba(214,255,246,0.92)'],
        [268, 8, 62, 240, 'rgba(255,243,206,0.72)'],
        [408, 40, 48, 200, 'rgba(188,228,255,0.6)'],
      ];
      boxes.forEach(function (box) {
        var bg = g.createLinearGradient(box[0], 0, box[0] + box[2], 0);
        bg.addColorStop(0, 'rgba(255,255,255,0)');
        bg.addColorStop(0.5, box[4]);
        bg.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = bg;
        g.fillRect(box[0], box[1], box[2], box[3]);
      });
      var spots = [
        [110, 62, 130, 'rgba(120,255,232,0.5)'],
        [400, 74, 104, 'rgba(255,232,170,0.4)'],
        [250, 196, 150, 'rgba(70,140,255,0.24)'],
      ];
      spots.forEach(function (spot) {
        var rg = g.createRadialGradient(spot[0], spot[1], 0, spot[0], spot[1], spot[2]);
        rg.addColorStop(0, spot[3]);
        rg.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = rg;
        g.fillRect(spot[0] - spot[2], spot[1] - spot[2], spot[2] * 2, spot[2] * 2);
      });
      var tex = track(new THREE.CanvasTexture(off));
      tex.mapping = THREE.EquirectangularReflectionMapping;
      if ('colorSpace' in tex) tex.colorSpace = THREE.SRGBColorSpace;
      var pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
      var target = pmrem.fromEquirectangular(tex);
      pmrem.dispose();
      track(target);
      scene.environment = target.texture;
      return target;
    }
    environment();

    /* ------------------------------------------------------ marks from SVG */

    function buildMark(text, options) {
      var parsed = new SVGLoader().parse(text);
      var shapes = [];
      parsed.paths.forEach(function (path) {
        SVGLoader.createShapes(path).forEach(function (shape) {
          shapes.push(shape);
        });
      });
      if (!shapes.length) return null;

      var geo = track(new THREE.ExtrudeGeometry(shapes, {
        depth: options.depth,
        bevelEnabled: true,
        bevelThickness: options.bevel,
        bevelSize: options.bevel * 0.85,
        bevelSegments: options.bevelSegments || 5,
        curveSegments: 8,
        steps: 1,
      }));
      geo.computeBoundingBox();
      var box = geo.boundingBox;
      var w = box.max.x - box.min.x;
      var h = box.max.y - box.min.y;
      var scale = options.width / Math.max(w, h);

      /* the source art is drawn with the origin at the top left, so the
         scene version is flipped back into the usual upright direction */
      geo.scale(scale, -scale, scale);
      geo.computeBoundingBox();
      var b2 = geo.boundingBox;
      geo.translate(
        -(b2.min.x + b2.max.x) / 2,
        -(b2.min.y + b2.max.y) / 2,
        -options.depth / 2
      );
      geo.computeVertexNormals();

      var mat = track(new THREE.MeshPhysicalMaterial({
        color: options.color,
        metalness: options.metalness,
        roughness: options.roughness,
        emissive: options.emissive,
        emissiveIntensity: options.emissiveIntensity,
        envMapIntensity: options.envMapIntensity,
        clearcoat: options.clearcoat,
        clearcoatRoughness: options.clearcoatRoughness,
        iridescence: options.iridescence,
        iridescenceIOR: options.iridescenceIOR,
        iridescenceThicknessRange: options.iridescenceThickness,
        reflectivity: options.reflectivity,
      }));

      return new THREE.Mesh(geo, mat);
    }

    var group = new THREE.Group();
    scene.add(group);

    var zenith = buildMark(svgText.zenith, {
      width: 1.74,
      depth: 0.54,
      bevel: 0.07,
      bevelSegments: 6,
      color: 0x16b39c,
      emissive: 0x0f8f7d,
      emissiveIntensity: 0.36,
      metalness: 0.35,
      roughness: 0.15,
      envMapIntensity: 1.35,
      clearcoat: 1,
      clearcoatRoughness: 0.02,
      iridescence: 0.24,
      iridescenceIOR: 1.6,
      iridescenceThickness: [130, 430],
      reflectivity: 0.55,
    });
    var canton = buildMark(svgText.canton, {
      width: 1.42,
      depth: 0.56,
      bevel: 0.074,
      bevelSegments: 6,
      color: 0xe8bd6a,
      emissive: 0xa97a1e,
      emissiveIntensity: 0.2,
      metalness: 0.72,
      roughness: 0.14,
      envMapIntensity: 1.5,
      clearcoat: 1,
      clearcoatRoughness: 0.03,
      iridescence: 0.2,
      iridescenceIOR: 1.5,
      iridescenceThickness: [180, 480],
      reflectivity: 0.68,
    });
    if (!zenith || !canton) return null;


    var ZENITH_X = -1.18;
    var CANTON_X = 1.18;
    zenith.position.set(ZENITH_X, 0, 0);
    canton.position.set(CANTON_X, 0, 0);
    group.add(zenith);
    group.add(canton);

    /* warm and cool pools of light behind each mark give the frame depth */
    var zenithHalo = halo(PALETTE.zenithGlow, 3.4, 0.34);
    if (zenithHalo) {
      zenithHalo.position.set(ZENITH_X, 0.05, -0.7);
      group.add(zenithHalo);
    }
    var cantonHalo = halo(PALETTE.cantonGlow, 2.9, 0.32);
    if (cantonHalo) {
      cantonHalo.position.set(CANTON_X, -0.02, -0.7);
      group.add(cantonHalo);
    }

    if (sprite) {
      var floorMat = track(new THREE.MeshBasicMaterial({
        map: sprite,
        color: 0x9fe8dd,
        transparent: true,
        opacity: 0.12,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }));
      var floorGeo = track(new THREE.PlaneGeometry(6.4, 2.2));
      var floor = new THREE.Mesh(floorGeo, floorMat);
      floor.position.set(0, -0.62, -0.9);
      group.add(floor);
    }

    /* a hairline orbit and a soft sheen give the frame the depth of a lit
       studio set without adding anything that competes with the marks */
    var orbitGeo = track(new THREE.TorusGeometry(2.02, 0.0045, 6, 128));
    var orbitMat = track(new THREE.MeshBasicMaterial({
      color: 0xbfeee4,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    var orbit = new THREE.Mesh(orbitGeo, orbitMat);
    orbit.scale.set(1, 0.36, 1);
    orbit.position.set(0, -0.02, -0.75);
    group.add(orbit);

    var sheenCanvas = document.createElement('canvas');
    sheenCanvas.width = 256;
    sheenCanvas.height = 64;
    var sheenCtx = sheenCanvas.getContext('2d');
    if (sheenCtx) {
      var band = sheenCtx.createLinearGradient(0, 0, 256, 0);
      band.addColorStop(0, 'rgba(255,255,255,0)');
      band.addColorStop(0.38, 'rgba(210,255,246,0.34)');
      band.addColorStop(0.62, 'rgba(255,240,205,0.28)');
      band.addColorStop(1, 'rgba(255,255,255,0)');
      sheenCtx.fillStyle = band;
      sheenCtx.fillRect(0, 0, 256, 64);
      var sheenTex = track(new THREE.CanvasTexture(sheenCanvas));
      if ('colorSpace' in sheenTex) sheenTex.colorSpace = THREE.SRGBColorSpace;
      var sheenMat = track(new THREE.MeshBasicMaterial({
        map: sheenTex,
        transparent: true,
        opacity: 0.085,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }));
      var sheenGeo = track(new THREE.PlaneGeometry(9.2, 3.8));
      var sheen = new THREE.Mesh(sheenGeo, sheenMat);
      sheen.position.set(-0.2, 0.1, -0.55);
      sheen.rotation.z = -0.34;
      group.add(sheen);
    }

    /* ------------------------------------------------------ joining light */

    var linkWidth = CANTON_X - ZENITH_X - 0.95;
    var linkGeo = track(new THREE.PlaneGeometry(linkWidth, 0.012));
    var linkMat = track(new THREE.MeshBasicMaterial({
      color: PALETTE.link,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    var link = new THREE.Mesh(linkGeo, linkMat);
    link.position.set((ZENITH_X + CANTON_X) / 2, 0, 0.02);
    group.add(link);

    var linkHalo = halo(0xd6fff5, 1.4, 0);
    if (linkHalo) {
      linkHalo.position.set((ZENITH_X + CANTON_X) / 2, 0, 0.04);
      group.add(linkHalo);
    }

    /* a single pulse of light runs along the link so the connection reads as
       live rather than a static rule */
    var pulse = halo(0xffffff, 0.5, 0);
    if (pulse) {
      pulse.position.set(ZENITH_X, 0, 0.06);
      group.add(pulse);
    }

    /* ------------------------------------------------------------- blocks */

    var BLOCKS = window.innerWidth < 720 ? 6 : 9;
    var blockGeo = track(new THREE.BoxGeometry(0.11, 0.11, 0.11));
    var blocks = [];
    for (var b = 0; b < BLOCKS; b++) {
      var mat = track(new THREE.MeshStandardMaterial({
        color: 0xffffff,
        emissive: 0x1a1a1a,
        metalness: 0.65,
        roughness: 0.22,
        envMapIntensity: 1.3,
        transparent: true,
        opacity: 1,
      }));
      var mesh = new THREE.Mesh(blockGeo, mat);
      var bloom = halo(0xffffff, 0.2, 0);
      if (bloom) {
        bloom.position.set(0, 0, 0);
        mesh.add(bloom);
      }
      mesh.visible = false;
      group.add(mesh);
      blocks.push({
        mesh: mesh,
        material: mat,
        bloom: bloom,
        alive: false,
        x: 0,
        y: 0,
        z: 0,
        born: 0,
        speed: 1,
        spin: 0,
      });
    }

    var COLOR_START = new THREE.Color(0xf7fffd);
    var COLOR_ZENITH = new THREE.Color(0x49e6cd);
    var COLOR_CANTON = new THREE.Color(0xf6d79a);
    var scratch = new THREE.Color();

    /* ---------------------------------------------------------- particles */

    var PARTICLES = window.innerWidth < 720 ? 60 : 110;
    var positions = new Float32Array(PARTICLES * 3);
    var colors = new Float32Array(PARTICLES * 3);
    var seeds = new Float32Array(PARTICLES);
    var particleTint = [new THREE.Color(0xcdeee9), new THREE.Color(0x8fe3d6), new THREE.Color(0xf3dcae)];
    for (var p = 0; p < PARTICLES; p++) {
      positions[p * 3] = (Math.random() - 0.5) * 5.8;
      positions[p * 3 + 1] = (Math.random() - 0.5) * 2.8;
      positions[p * 3 + 2] = (Math.random() - 0.5) * 1.8 - 0.5;
      var tint = particleTint[p % 3];
      colors[p * 3] = tint.r;
      colors[p * 3 + 1] = tint.g;
      colors[p * 3 + 2] = tint.b;
      seeds[p] = Math.random() * Math.PI * 2;
    }
    var particleGeo = track(new THREE.BufferGeometry());
    particleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    particleGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    var particleMat = track(new THREE.PointsMaterial({
      size: 0.024,
      vertexColors: true,
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
    }));
    var points = new THREE.Points(particleGeo, particleMat);
    group.add(points);

    /* -------------------------------------------------------------- light */

    function addLight(light) {
      scene.add(light);
      return light;
    }

    addLight(new THREE.AmbientLight(0xbcd8d6, 0.34));
    var key = addLight(new THREE.DirectionalLight(0xf2fbff, 2.15));
    key.position.set(2.2, 3, 4.4);
    var fill = addLight(new THREE.DirectionalLight(0x9fdfd4, 0.8));
    fill.position.set(-2.4, 0.6, 3.2);
    var rimZenith = addLight(new THREE.PointLight(0x35e0c4, 22, 6.5, 2.2));
    rimZenith.position.set(ZENITH_X - 0.75, 0.85, 1.9);
    var rimCanton = addLight(new THREE.PointLight(0xffcf7a, 19, 6.5, 2.2));
    rimCanton.position.set(CANTON_X + 0.75, -0.6, 1.9);
    var backCool = addLight(new THREE.PointLight(0x7fffe4, 10, 7, 2.4));
    backCool.position.set(ZENITH_X - 1.1, 1.2, -2.4);
    var backWarm = addLight(new THREE.PointLight(0xffd79a, 9, 7, 2.4));
    backWarm.position.set(CANTON_X + 1.1, -1, -2.4);
    /* a slow sweep light makes the bevels flash one after another, which is
       what sells the faceted crystal read as the scene idles */
    var sparkle = addLight(new THREE.PointLight(0xffffff, 5.5, 10, 2));

    /* ------------------------------------------------------------- layout */

    var halfW = 2.62;
    var halfH = 1.36;
    var pointer = { x: 0, y: 0, tx: 0, ty: 0 };

    function resize() {
      var w = host.clientWidth;
      var h = host.clientHeight;
      if (!w || !h) return;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      var tan = Math.tan((camera.fov * Math.PI) / 360);
      var distH = halfH / tan;
      var distW = halfW / (tan * camera.aspect);
      camera.position.z = Math.max(distH, distW) * 1.16 + 0.9;
      camera.updateProjectionMatrix();
    }

    function onPointer(event) {
      var box = host.getBoundingClientRect();
      if (!box.width || !box.height) return;
      pointer.tx = ((event.clientX - box.left) / box.width - 0.5) * 2;
      pointer.ty = ((event.clientY - box.top) / box.height - 0.5) * 2;
    }
    if (!reduced) host.addEventListener('pointermove', onPointer, { passive: true });

    /* ------------------------------------------------------------ drawing */

    var SPIN_END = 2.2;
    var APPROACH_END = 3.5;

    function easeInOutCubic(v) {
      return v < 0.5 ? 4 * v * v * v : 1 - Math.pow(-2 * v + 2, 3) / 2;
    }

    function placeMark(mesh, side, t, progress) {
      var targetX = side === 'left' ? ZENITH_X : CANTON_X;
      var parkX = side === 'left' ? -2.02 : 2.02;
      var phase = side === 'left' ? 0 : 1.5;
      var swap = side === 'left' ? 1 : -1;

      /* one clean turn on the spot, which is where the relief and the bevels
         read, then a short glide inward so the two marks meet */
      var spin = easeInOutCubic(clamp01((t - 0.25) / (SPIN_END - 0.25)));
      var approach = easeInOutCubic(clamp01((t - SPIN_END) / (APPROACH_END - SPIN_END)));
      var appear = easeOutCubic(clamp01(t / 0.75));

      mesh.rotation.y =
        spin * Math.PI * 2 +
        lerp(swap * 0.44, swap * 0.38, approach) +
        Math.sin(t * 0.36 + phase) * 0.05 * approach;
      mesh.rotation.z = lerp(Math.sin(spin * Math.PI) * swap * 0.09, 0, approach) +
        Math.sin(t * 0.4 + phase) * 0.045 * approach;
      mesh.rotation.x = lerp(Math.sin(spin * Math.PI) * 0.16, swap * 0.06, approach) +
        Math.sin(t * 0.33 + phase * 0.8) * 0.03 * approach;

      mesh.position.x = lerp(parkX, targetX, approach) + Math.sin(t * 0.74 + phase) * 0.03 * approach;
      mesh.position.y = Math.sin(t * 0.56 + phase) * 0.05 * approach;
      mesh.position.z = (1 - appear) * 1.1 + Math.sin(t * 0.46 + phase * 1.3) * 0.07 * approach;
      mesh.scale.setScalar(0.6 + 0.05 * appear + 0.35 * approach);
    }

    function blockColor(x) {
      if (x <= ZENITH_X) {
        return scratch.copy(COLOR_START).lerp(COLOR_ZENITH, smooth(-3.4, ZENITH_X, x));
      }
      return scratch.copy(COLOR_ZENITH).lerp(COLOR_CANTON, smooth(ZENITH_X, CANTON_X + 0.2, x));
    }

    function spawnBlock(t) {
      for (var i = 0; i < blocks.length; i++) {
        var item = blocks[i];
        if (item.alive) continue;
        item.alive = true;
        item.born = t;
        item.x = -3.5;
        item.y = (Math.random() - 0.5) * 1.05;
        item.z = (Math.random() - 0.5) * 0.85;
        item.speed = 0.92 + Math.random() * 0.4;
        item.spin = (Math.random() - 0.5) * 0.02;
        item.mesh.visible = true;
        item.mesh.scale.setScalar(0.9 + Math.random() * 0.45);
        return;
      }
    }

    function paint(t) {
      var enter = clamp01(t / 3);
      placeMark(zenith, 'left', t, enter);
      placeMark(canton, 'right', t, enter);

      if (zenithHalo) zenithHalo.material.opacity = 0.22 + 0.34 * easeOutCubic(enter);
      if (cantonHalo) cantonHalo.material.opacity = 0.2 + 0.32 * easeOutCubic(enter);

      orbitMat.opacity = 0.1 + 0.07 * Math.sin(t * 0.5) * easeOutCubic(enter);

      var linkIn = smooth(3.15, 3.85, t);
      linkMat.opacity = 0.7 * linkIn;
      if (linkHalo) linkHalo.material.opacity = 0.38 * linkIn;
      link.scale.x = Math.max(0.02, easeOutCubic(linkIn));

      if (pulse) {
        var cycle = ((t - 3.85) % 3.2) / 3.2;
        var traveling = t > 3.85 ? cycle : 0;
        pulse.position.x = lerp(ZENITH_X + 0.45, CANTON_X - 0.45, traveling);
        pulse.material.opacity = t > 3.85 ? 0.55 * Math.sin(Math.PI * cycle) * linkIn : 0;
      }

      if (t > 3.6) {
        var expected = Math.floor((t - 3.6) / 0.48);
        for (var s = 0; s < blocks.length; s++) {
          if (!blocks[s].alive && expected > 0) {
            spawnBlock(t - ((t - 3.6) % 0.48) + s * 0.0001);
            expected--;
          }
        }
      }

      for (var i = 0; i < blocks.length; i++) {
        var item = blocks[i];
        if (!item.alive) continue;
        var age = t - item.born;
        var x = -3.5 + age * item.speed;
        item.mesh.position.set(
          x,
          item.y + Math.sin(t * 1.05 + i) * 0.08,
          item.z + Math.sin(t * 0.7 + i * 1.7) * 0.05
        );
        item.mesh.rotation.x += 0.011 + item.spin;
        item.mesh.rotation.y += 0.015;
        var tintColor = blockColor(x);
        item.material.color.copy(tintColor);

        var fadeIn = clamp01(age / 0.5);
        var fadeOut = 1 - smooth(1.95, 2.95, x);
        item.material.opacity = Math.min(fadeIn, fadeOut);
        var shrink = fadeOut < 1 ? 0.35 + 0.65 * fadeOut : 1;
        item.mesh.scale.setScalar(shrink * (0.9 + (i % 3) * 0.07));
        if (item.bloom) {
          item.bloom.material.color.copy(tintColor);
          item.bloom.material.opacity = 0.14 * item.material.opacity;
        }
        item.mesh.visible = item.material.opacity > 0.02;

        if (x > 3.35) {
          item.alive = false;
          item.mesh.visible = false;
        }
      }

      var pos = particleGeo.attributes.position;
      for (var q = 0; q < PARTICLES; q++) {
        var y = pos.getY(q) + Math.sin(t * 0.5 + seeds[q]) * 0.0007;
        pos.setY(q, y > 1.5 ? -1.5 : y);
      }
      pos.needsUpdate = true;
      particleMat.opacity = 0.34 + 0.16 * Math.sin(t * 0.6);

      pointer.x += (pointer.tx - pointer.x) * 0.04;
      pointer.y += (pointer.ty - pointer.y) * 0.04;
      group.rotation.y = pointer.x * 0.09;
      group.rotation.x = -pointer.y * 0.05;

      sparkle.position.set(Math.cos(t * 0.42) * 3.3, Math.sin(t * 0.31) * 1.9, 2.7);

      camera.position.x = Math.sin(t * 0.19) * 0.12;
      camera.position.y = 0.14 + Math.cos(t * 0.16) * 0.07;
      camera.lookAt(0, 0, 0);

      renderer.render(scene, camera);
    }

    return {
      resize: resize,
      paint: paint,
      getTime: function () { return clock.getElapsedTime(); },
      dispose: function () {
        if (!reduced) host.removeEventListener('pointermove', onPointer);
        disposables.forEach(function (d) {
          if (d && typeof d.dispose === 'function') d.dispose();
        });
        renderer.dispose();
        if (renderer.forceContextLoss) renderer.forceContextLoss();
      },
    };
  }

  /* ------------------------------------------------------------- lifecycle */

  function mount(host) {
    if (host.dataset.motionReady === '1') return;
    host.dataset.motionReady = '1';

    if (reduced || weakDevice() || !hasWebGL()) {
      host.classList.add('is-static');
      return;
    }

    var canvas = document.createElement('canvas');
    canvas.className = 'hero-motion-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    host.appendChild(canvas);

    var state = {
      host: host,
      canvas: canvas,
      scene: null,
      raf: 0,
      visible: true,
      disposed: false,
      started: false,
    };
    instances.push(state);

    function stop() {
      if (state.raf) cancelAnimationFrame(state.raf);
      state.raf = 0;
    }

    function loop() {
      if (state.disposed || !state.scene) return;
      state.raf = requestAnimationFrame(loop);
      if (document.visibilityState === 'hidden' || !state.visible) return;
      state.scene.paint(state.scene.getTime());
    }

    function start() {
      if (state.disposed || !state.scene || state.raf) return;
      if (document.visibilityState === 'hidden' || !state.visible) return;
      state.raf = requestAnimationFrame(loop);
    }

    function load() {
      if (state.started) return;
      state.started = true;
      Promise.all([
        import(VENDOR.three),
        import(VENDOR.svg),
        fetch(LOGOS.zenith).then(function (r) { return r.text(); }),
        fetch(LOGOS.canton).then(function (r) { return r.text(); }),
      ]).then(function (result) {
        if (state.disposed) return;
        var THREE = result[0];
        var SVGLoader = result[1].SVGLoader;
        var scene = createScene(THREE, SVGLoader, host, canvas, {
          zenith: result[2],
          canton: result[3],
        });
        if (!scene) {
          host.classList.add('is-static');
          canvas.remove();
          return;
        }
        state.scene = scene;
        scene.resize();
        host.classList.add('is-live');
        scene.paint(reduced ? 4.4 : 0);
        if (!reduced) loop();
      }).catch(function () {
        host.classList.add('is-static');
        canvas.remove();
      });
    }

    var io = null;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          state.visible = entry.isIntersecting;
          if (entry.isIntersecting) {
            load();
            start();
          } else {
            stop();
          }
        });
      }, { rootMargin: '160px' });
      io.observe(host);
    } else {
      load();
    }

    state.resizeObserver = null;
    if ('ResizeObserver' in window) {
      var ro = new ResizeObserver(function () {
        if (state.scene) state.scene.resize();
      });
      ro.observe(host);
      state.resizeObserver = ro;
    } else {
      window.addEventListener('resize', function () {
        if (state.scene) state.scene.resize();
      });
    }

    function onVisibility() {
      if (document.visibilityState === 'hidden') stop();
      else start();
    }
    document.addEventListener('visibilitychange', onVisibility);

    state.dispose = function () {
      state.disposed = true;
      stop();
      if (io) io.disconnect();
      if (state.resizeObserver) state.resizeObserver.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      if (state.scene) state.scene.dispose();
      canvas.remove();
      host.classList.remove('is-live');
      host.dataset.motionReady = '';
    };
  }

  function scan() {
    queued = false;
    var hosts = document.querySelectorAll('.hero-motion');
    for (var i = 0; i < hosts.length; i++) {
      if (!hosts[i].dataset.motionReady) mount(hosts[i]);
    }
    /* release scenes whose hero has left the document */
    instances = instances.filter(function (state) {
      if (document.body.contains(state.host)) return true;
      state.dispose();
      return false;
    });
  }

  function schedule() {
    if (queued) return;
    queued = true;
    (window.requestAnimationFrame || setTimeout)(scan);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', schedule);
  } else {
    schedule();
  }
  window.addEventListener('hashchange', schedule);
  if ('MutationObserver' in window) {
    var target = document.getElementById('app');
    if (target) new MutationObserver(schedule).observe(target, { childList: true });
  }

  window.ZenithHeroMotion = { init: scan };
})();
