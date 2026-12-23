/* WebGL2 Liquid Glass Engine + Spring Physics Controls
 * Single-pass SDF lens refraction, chromatic dispersion, Fresnel specular & idle-pause loop.
 */

const canvas = document.getElementById('gl-canvas')
const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'high-performance' })

const optics = {
  scene: 'sunset', // sunset | editorial | dark
  refractionEnabled: true,
  chromaEnabled: true,
  refractionStrength: 1.0,
  blurRadius: 6.0,
  pointerX: window.innerWidth * 0.5,
  pointerY: window.innerHeight * 0.35,
  dirtyFrames: 60,
}

function wake(frames = 45) {
  optics.dirtyFrames = Math.max(optics.dirtyFrames, frames)
  if (!rafRunning) startLoop()
}

/* ==================== PROCEDURAL HIGH-DETAIL BACKDROP TEXTURE ==================== */
const bgCanvas = document.createElement('canvas')
const bgCtx = bgCanvas.getContext('2d')

function paintBackdrop(w, h) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  bgCanvas.width = Math.max(1, Math.floor(w * dpr))
  bgCanvas.height = Math.max(1, Math.floor(h * dpr))
  bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0)

  if (optics.scene === 'sunset') {
    const g = bgCtx.createLinearGradient(0, 0, w, h)
    g.addColorStop(0, '#fff5eb')
    g.addColorStop(0.35, '#ffd7c4')
    g.addColorStop(0.68, '#d8e4ff')
    g.addColorStop(1, '#c9f3e7')
    bgCtx.fillStyle = g
    bgCtx.fillRect(0, 0, w, h)

    // Vibrant organic orbs for rich refraction
    const orbs = [
      [w * 0.18, h * 0.25, 220, 'rgba(255, 92, 57, 0.72)'],
      [w * 0.78, h * 0.22, 240, 'rgba(59, 130, 246, 0.58)'],
      [w * 0.55, h * 0.74, 270, 'rgba(20, 184, 166, 0.62)'],
      [w * 0.24, h * 0.80, 180, 'rgba(245, 158, 11, 0.55)'],
    ]
    for (const [ox, oy, r, col] of orbs) {
      const rg = bgCtx.createRadialGradient(ox, oy, 10, ox, oy, r)
      rg.addColorStop(0, col)
      rg.addColorStop(1, 'rgba(255,255,255,0)')
      bgCtx.fillStyle = rg
      bgCtx.beginPath()
      bgCtx.arc(ox, oy, r, 0, Math.PI * 2)
      bgCtx.fill()
    }
  } else if (optics.scene === 'editorial') {
    bgCtx.fillStyle = '#fbfaf6'
    bgCtx.fillRect(0, 0, w, h)

    // Sharp grid lines so optical bending is unmistakably visible
    bgCtx.strokeStyle = 'rgba(24, 24, 27, 0.10)'
    bgCtx.lineWidth = 1
    for (let x = 0; x < w; x += 36) {
      bgCtx.beginPath()
      bgCtx.moveTo(x, 0)
      bgCtx.lineTo(x, h)
      bgCtx.stroke()
    }
    for (let y = 0; y < h; y += 36) {
      bgCtx.beginPath()
      bgCtx.moveTo(0, y)
      bgCtx.lineTo(w, y)
      bgCtx.stroke()
    }

    // Bold geometric shapes & high-contrast editorial typography behind the glass
    bgCtx.fillStyle = '#e04f33'
    bgCtx.beginPath()
    bgCtx.arc(w * 0.76, h * 0.34, 115, 0, Math.PI * 2)
    bgCtx.fill()

    bgCtx.fillStyle = '#264673'
    bgCtx.fillRect(w * 0.12, h * 0.54, 180, 180)

    bgCtx.fillStyle = '#14b8a6'
    bgCtx.beginPath()
    bgCtx.arc(w * 0.56, h * 0.76, 95, 0, Math.PI * 2)
    bgCtx.fill()
  } else {
    const g = bgCtx.createLinearGradient(0, 0, w, h)
    g.addColorStop(0, '#090d16')
    g.addColorStop(0.5, '#111827')
    g.addColorStop(1, '#0f172a')
    bgCtx.fillStyle = g
    bgCtx.fillRect(0, 0, w, h)

    const orbs = [
      [w * 0.22, h * 0.30, 260, 'rgba(56, 189, 248, 0.45)'],
      [w * 0.76, h * 0.28, 250, 'rgba(168, 85, 247, 0.45)'],
      [w * 0.52, h * 0.78, 280, 'rgba(20, 184, 166, 0.42)'],
    ]
    for (const [ox, oy, r, col] of orbs) {
      const rg = bgCtx.createRadialGradient(ox, oy, 10, ox, oy, r)
      rg.addColorStop(0, col)
      rg.addColorStop(1, 'rgba(0,0,0,0)')
      bgCtx.fillStyle = rg
      bgCtx.beginPath()
      bgCtx.arc(ox, oy, r, 0, Math.PI * 2)
      bgCtx.fill()
    }
  }

  // Crisp background watermark typography across all scenes to showcase magnification & refraction
  bgCtx.save()
  bgCtx.font = '800 68px -apple-system, BlinkMacSystemFont, Inter, sans-serif'
  bgCtx.fillStyle = optics.scene === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.09)'
  bgCtx.fillText('LIQUID GLASS', 48, h * 0.45)
  bgCtx.font = '700 42px ui-monospace, SFMono-Regular, Menlo, monospace'
  bgCtx.fillStyle = optics.scene === 'dark' ? 'rgba(125,211,252,0.16)' : 'rgba(224,79,51,0.18)'
  bgCtx.fillText('Snell n=1.48 · SDF Lens', 52, h * 0.62)
  bgCtx.restore()
}

/* ==================== WEBGL2 SINGLE-PASS REFRACTION SHADER ==================== */
const MAX_LENSES = 24
let program = null
let bgTexture = null
let uniforms = {}

function initWebGL2() {
  if (!gl) {
    document.body.classList.add('no-webgl')
    const badge = document.getElementById('gl-badge')
    if (badge) badge.textContent = 'CSS Fallback'
    return false
  }

  const vsSrc = `#version 300 es
  in vec2 a_pos;
  out vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    v_uv.y = 1.0 - v_uv.y;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }`

  const fsSrc = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 outColor;

  uniform sampler2D u_bg;
  uniform vec2 u_res;
  uniform vec2 u_pointer;
  uniform int u_count;
  uniform vec4 u_rects[${MAX_LENSES}]; // x, y, w, h in CSS px
  uniform float u_radii[${MAX_LENSES}];
  uniform float u_refract;
  uniform float u_chroma;
  uniform float u_blur;
  uniform float u_dark;

  float sdRoundedBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
  }

  vec3 sampleBlur(vec2 uv, float radiusPx) {
    if (radiusPx <= 0.25) return texture(u_bg, clamp(uv, 0.001, 0.999)).rgb;
    vec2 texel = radiusPx / u_res;
    vec3 sum = vec3(0.0);
    sum += texture(u_bg, clamp(uv + vec2(-1.0, -1.0) * texel, 0.001, 0.999)).rgb * 0.09;
    sum += texture(u_bg, clamp(uv + vec2( 0.0, -1.0) * texel, 0.001, 0.999)).rgb * 0.12;
    sum += texture(u_bg, clamp(uv + vec2( 1.0, -1.0) * texel, 0.001, 0.999)).rgb * 0.09;
    sum += texture(u_bg, clamp(uv + vec2(-1.0,  0.0) * texel, 0.001, 0.999)).rgb * 0.12;
    sum += texture(u_bg, clamp(uv, 0.001, 0.999)).rgb * 0.16;
    sum += texture(u_bg, clamp(uv + vec2( 1.0,  0.0) * texel, 0.001, 0.999)).rgb * 0.12;
    sum += texture(u_bg, clamp(uv + vec2(-1.0,  1.0) * texel, 0.001, 0.999)).rgb * 0.09;
    sum += texture(u_bg, clamp(uv + vec2( 0.0,  1.0) * texel, 0.001, 0.999)).rgb * 0.12;
    sum += texture(u_bg, clamp(uv + vec2( 1.0,  1.0) * texel, 0.001, 0.999)).rgb * 0.09;
    return sum;
  }

  void main() {
    vec2 px = v_uv * u_res;
    vec3 baseCol = texture(u_bg, v_uv).rgb;
    vec3 finalCol = baseCol;

    for (int i = 0; i < ${MAX_LENSES}; i++) {
      if (i >= u_count) break;
      vec4 r = u_rects[i];
      vec2 halfSize = r.zw * 0.5;
      vec2 center = r.xy + halfSize;
      vec2 p = px - center;
      float rad = min(u_radii[i], min(halfSize.x, halfSize.y));
      float d = sdRoundedBox(p, halfSize, rad);

      if (d < 1.5) {
        // Compute lens surface normal via finite difference on SDF
        float eps = 1.5;
        float dx = sdRoundedBox(p + vec2(eps, 0.0), halfSize, rad) - sdRoundedBox(p - vec2(eps, 0.0), halfSize, rad);
        float dy = sdRoundedBox(p + vec2(0.0, eps), halfSize, rad) - sdRoundedBox(p - vec2(0.0, eps), halfSize, rad);
        vec2 grad = normalize(vec2(dx, dy) + 1e-5);

        // Bevel rim curve: strong curvature near the outer 18px rim, gentle dome across center
        float edgeDepth = clamp(-d / 20.0, 0.0, 1.0);
        float rimCurve = pow(1.0 - edgeDepth, 2.2);
        vec2 centerCurve = (p / max(halfSize, vec2(1.0))) * 0.22;
        vec2 refractOffset = (grad * rimCurve * 26.0 + centerCurve * 14.0) * u_refract;

        vec2 refractedUv = v_uv - refractOffset / u_res;
        float disp = u_chroma * (0.0028 + 0.0045 * rimCurve);

        vec3 glassCol;
        if (u_chroma > 0.01) {
          float cr = sampleBlur(refractedUv + grad * disp, u_blur).r;
          float cg = sampleBlur(refractedUv, u_blur).g;
          float cb = sampleBlur(refractedUv - grad * disp, u_blur).b;
          glassCol = vec3(cr, cg, cb);
        } else {
          glassCol = sampleBlur(refractedUv, u_blur);
        }

        // Subtle glass tint + Fresnel specular highlight toward pointer & top-left light
        vec2 lightDir = normalize(u_pointer - center);
        float spec = pow(max(0.0, dot(grad, lightDir)), 3.0) * rimCurve * 0.55;
        float topRim = max(0.0, -grad.y * 0.6 - grad.x * 0.4) * rimCurve * 0.42;
        vec3 tint = u_dark > 0.5 ? vec3(0.14, 0.19, 0.30) : vec3(1.0, 1.0, 1.0);
        float tintMix = u_dark > 0.5 ? 0.14 : 0.20;
        glassCol = mix(glassCol, tint, tintMix) + vec3(spec + topRim);

        float alpha = smoothstep(1.2, -1.0, d);
        finalCol = mix(finalCol, glassCol, alpha);
      }
    }

    outColor = vec4(finalCol, 1.0);
  }`

  const compile = (type, src) => {
    const sh = gl.createShader(type)
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh))
    }
    return sh
  }

  program = gl.createProgram()
  gl.attachShader(program, compile(gl.VERTEX_SHADER, vsSrc))
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fsSrc))
  gl.linkProgram(program)
  gl.useProgram(program)

  const buf = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buf)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(program, 'a_pos')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

  bgTexture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, bgTexture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

  uniforms = {
    bg: gl.getUniformLocation(program, 'u_bg'),
    res: gl.getUniformLocation(program, 'u_res'),
    pointer: gl.getUniformLocation(program, 'u_pointer'),
    count: gl.getUniformLocation(program, 'u_count'),
    rects: gl.getUniformLocation(program, 'u_rects'),
    radii: gl.getUniformLocation(program, 'u_radii'),
    refract: gl.getUniformLocation(program, 'u_refract'),
    chroma: gl.getUniformLocation(program, 'u_chroma'),
    blur: gl.getUniformLocation(program, 'u_blur'),
    dark: gl.getUniformLocation(program, 'u_dark'),
  }
  return true
}

function syncBackdropTexture() {
  const w = window.innerWidth
  const h = window.innerHeight
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.max(1, Math.floor(w * dpr))
  canvas.height = Math.max(1, Math.floor(h * dpr))
  paintBackdrop(w, h)
  if (!gl) return
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.bindTexture(gl.TEXTURE_2D, bgTexture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bgCanvas)
  wake(20)
}

function renderWebGL2() {
  if (!gl || !program) return
  const els = [...document.querySelectorAll('[data-glass]')].slice(0, MAX_LENSES)
  const rectArr = new Float32Array(MAX_LENSES * 4)
  const radArr = new Float32Array(MAX_LENSES)
  let count = 0

  for (const el of els) {
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) continue
    rectArr[count * 4 + 0] = r.left
    rectArr[count * 4 + 1] = r.top
    rectArr[count * 4 + 2] = r.width
    rectArr[count * 4 + 3] = r.height
    radArr[count] = Number(el.dataset.radius || 20)
    count++
  }

  gl.useProgram(program)
  gl.uniform1i(uniforms.bg, 0)
  gl.uniform2f(uniforms.res, window.innerWidth, window.innerHeight)
  gl.uniform2f(uniforms.pointer, optics.pointerX, optics.pointerY)
  gl.uniform1i(uniforms.count, count)
  gl.uniform4fv(uniforms.rects, rectArr)
  gl.uniform1fv(uniforms.radii, radArr)
  gl.uniform1f(uniforms.refract, optics.refractionEnabled ? optics.refractionStrength : 0.0)
  gl.uniform1f(uniforms.chroma, optics.chromaEnabled ? 1.0 : 0.0)
  gl.uniform1f(uniforms.blur, optics.blurRadius)
  gl.uniform1f(uniforms.dark, optics.scene === 'dark' ? 1.0 : 0.0)
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
}

/* ==================== SPRING PHYSICS SYSTEM ==================== */
const springs = []

function createSpring(initial, stiffness = 380, damping = 22, onUpdate) {
  const sp = {
    value: initial,
    target: initial,
    velocity: 0,
    stiffness,
    damping,
    onUpdate,
    setTarget(t) {
      sp.target = t
      wake(30)
    },
    snap(v) {
      sp.value = v
      sp.target = v
      sp.velocity = 0
      sp.onUpdate?.(v, 0)
      wake(10)
    },
  }
  springs.push(sp)
  return sp
}

function stepSprings(dt) {
  let anyActive = false
  const clampedDt = Math.min(dt, 0.032)
  for (const sp of springs) {
    const disp = sp.value - sp.target
    const force = -sp.stiffness * disp - sp.damping * sp.velocity
    sp.velocity += force * clampedDt
    sp.value += sp.velocity * clampedDt
    if (Math.abs(sp.velocity) > 0.0005 || Math.abs(sp.value - sp.target) > 0.0005) {
      anyActive = true
    } else {
      sp.value = sp.target
      sp.velocity = 0
    }
    sp.onUpdate?.(sp.value, sp.velocity)
  }
  return anyActive
}

let rafRunning = false
let lastPerf = 0

function startLoop() {
  if (rafRunning) return
  rafRunning = true
  lastPerf = performance.now()
  requestAnimationFrame(loop)
}

function loop(now) {
  const dt = (now - lastPerf) / 1000
  lastPerf = now
  const activeSprings = stepSprings(dt)
  renderWebGL2()
  if (activeSprings) {
    optics.dirtyFrames = Math.max(optics.dirtyFrames, 4)
  } else if (optics.dirtyFrames > 0) {
    optics.dirtyFrames--
  }

  if (activeSprings || optics.dirtyFrames > 0) {
    requestAnimationFrame(loop)
  } else {
    rafRunning = false
  }
}

/* ==================== INTERACTIVE CONTROLS ==================== */

// 1. Tactile Spring Buttons
document.querySelectorAll('[data-spring-btn]').forEach((btn) => {
  const sp = createSpring(1, 420, 20, (v) => {
    btn.style.transform = `scale(${v.toFixed(4)})`
  })
  btn.addEventListener('pointerenter', () => sp.setTarget(1.045))
  btn.addEventListener('pointerleave', () => sp.setTarget(1.0))
  btn.addEventListener('pointerdown', () => sp.setTarget(0.93))
  btn.addEventListener('pointerup', () => sp.setTarget(1.045))
})

document.getElementById('btn-pulse')?.addEventListener('click', () => {
  springs.forEach((sp, i) => {
    if (i % 2 === 0) sp.velocity += 2.2
  })
  wake(40)
})

// 2. Scene Tabs with Sliding Glass Indicator
const tabsShell = document.getElementById('scene-tabs')
const tabIndicator = document.getElementById('tab-indicator')
const tabBtns = [...tabsShell.querySelectorAll('.tab-btn')]
const tabXSpring = createSpring(0, 340, 26, (v, vel) => {
  const stretch = 1 + Math.min(0.12, Math.abs(vel) * 0.00025)
  tabIndicator.style.transform = `translateX(${v.toFixed(2)}px) scaleX(${stretch.toFixed(3)})`
})
const tabWSpring = createSpring(100, 340, 26, (v) => {
  tabIndicator.style.width = `${v.toFixed(2)}px`
})

function selectTab(btn, instant = false) {
  tabBtns.forEach((b) => b.classList.toggle('active', b === btn))
  const left = btn.offsetLeft - 4
  const width = btn.offsetWidth
  if (instant) {
    tabXSpring.snap(left)
    tabWSpring.snap(width)
  } else {
    tabXSpring.setTarget(left)
    tabWSpring.setTarget(width)
  }
  optics.scene = btn.dataset.scene
  document.body.classList.toggle('dark-scene', optics.scene === 'dark')
  syncBackdropTexture()
}

tabBtns.forEach((btn) => btn.addEventListener('click', () => selectTab(btn)))

// 3. Spring Toggle Switches
function wireSwitch(id, initialOn, onChange) {
  const el = document.getElementById(id)
  const thumb = el.querySelector('.switch-thumb')
  let on = initialOn
  const sp = createSpring(on ? 24 : 0, 460, 24, (v, vel) => {
    const stretchX = 1 + Math.min(0.32, Math.abs(vel) * 0.0018)
    const squashY = 1 - Math.min(0.14, Math.abs(vel) * 0.0007)
    thumb.style.transform = `translateX(${v.toFixed(2)}px) scale(${stretchX.toFixed(3)}, ${squashY.toFixed(3)})`
  })
  const toggle = () => {
    on = !on
    el.classList.toggle('on', on)
    el.setAttribute('aria-checked', String(on))
    sp.setTarget(on ? 24 : 0)
    onChange(on)
    wake(35)
  }
  el.addEventListener('click', toggle)
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() }
  })
}

wireSwitch('sw-refract', true, (v) => { optics.refractionEnabled = v })
wireSwitch('sw-chroma', true, (v) => { optics.chromaEnabled = v })

// 4. Refractive Glass Sliders
function wireSlider(id, onVal) {
  const el = document.getElementById(id)
  const knob = el.querySelector('.slider-knob')
  const fill = el.querySelector('.slider-track-fill')
  let val = Number(el.dataset.value || 0.5)
  const knobScale = createSpring(1, 420, 22, (s) => {
    const maxX = Math.max(1, el.clientWidth - 52)
    knob.style.transform = `translateX(${(val * maxX).toFixed(2)}px) scale(${s.toFixed(3)})`
    fill.style.width = `${(val * maxX + 20).toFixed(2)}px`
  })

  const updateFromClientX = (cx) => {
    const r = el.getBoundingClientRect()
    const maxX = Math.max(1, r.width - 52)
    val = Math.min(1, Math.max(0, (cx - r.left - 26) / maxX))
    knob.style.transform = `translateX(${(val * maxX).toFixed(2)}px) scale(${knobScale.value.toFixed(3)})`
    fill.style.width = `${(val * maxX + 20).toFixed(2)}px`
    onVal(val)
    wake(15)
  }

  let dragging = false
  el.addEventListener('pointerdown', (e) => {
    dragging = true
    el.setPointerCapture(e.pointerId)
    knobScale.setTarget(1.16)
    updateFromClientX(e.clientX)
  })
  el.addEventListener('pointermove', (e) => {
    if (dragging) updateFromClientX(e.clientX)
  })
  const stopDrag = () => {
    if (!dragging) return
    dragging = false
    knobScale.setTarget(1.0)
  }
  el.addEventListener('pointerup', stopDrag)
  el.addEventListener('pointercancel', stopDrag)
  requestAnimationFrame(() => knobScale.snap(1))
}

wireSlider('sl-refract', (v) => {
  optics.refractionStrength = 0.2 + v * 1.6
  document.getElementById('val-refract').textContent = `${optics.refractionStrength.toFixed(2)}×`
})

wireSlider('sl-blur', (v) => {
  optics.blurRadius = v * 16.0
  document.getElementById('val-blur').textContent = `${optics.blurRadius.toFixed(1)} px`
})

// 5. Slide-to-Confirm
const confirmTrack = document.getElementById('confirm-track')
const confirmKnob = document.getElementById('confirm-knob')
const confirmLabel = document.getElementById('confirm-label')
const confirmState = document.getElementById('confirm-state')
let confirmed = false
let confirmDragging = false
let confirmStartX = 0
const confirmSpring = createSpring(0, 320, 24, (x) => {
  confirmKnob.style.transform = `translateX(${x.toFixed(2)}px)`
})

confirmKnob.addEventListener('pointerdown', (e) => {
  confirmDragging = true
  confirmKnob.setPointerCapture(e.pointerId)
  confirmStartX = e.clientX - confirmSpring.value
})

confirmKnob.addEventListener('pointermove', (e) => {
  if (!confirmDragging || confirmed) return
  const maxX = Math.max(1, confirmTrack.clientWidth - 52)
  const nextX = Math.min(maxX, Math.max(0, e.clientX - confirmStartX))
  confirmSpring.snap(nextX)
  confirmLabel.style.opacity = String(Math.max(0.15, 1 - nextX / maxX))
})

const endConfirmDrag = () => {
  if (!confirmDragging) return
  confirmDragging = false
  if (confirmed) return
  const maxX = Math.max(1, confirmTrack.clientWidth - 52)
  if (confirmSpring.value >= maxX * 0.85) {
    confirmed = true
    confirmSpring.setTarget(maxX)
    confirmTrack.classList.add('confirmed')
    confirmKnob.textContent = '✓'
    confirmLabel.textContent = 'Confirmed! Click to reset'
    confirmLabel.style.opacity = '1'
    confirmState.textContent = 'Confirmed'
  } else {
    confirmSpring.setTarget(0)
    confirmLabel.style.opacity = '1'
  }
}

confirmKnob.addEventListener('pointerup', endConfirmDrag)
confirmKnob.addEventListener('pointercancel', endConfirmDrag)
confirmTrack.addEventListener('click', (e) => {
  if (!confirmed || e.target === confirmKnob) return
  confirmed = false
  confirmSpring.setTarget(0)
  confirmTrack.classList.remove('confirmed')
  confirmKnob.textContent = '→'
  confirmLabel.textContent = 'Slide to confirm →'
  confirmState.textContent = 'Ready'
})

// 6. Draggable Free-Floating Glass Lens
const lens = document.getElementById('floating-lens')
let lensDrag = false
let lensOffsetX = 0
let lensOffsetY = 0
let lensLeft = null
let lensTop = null

lens.addEventListener('pointerdown', (e) => {
  lensDrag = true
  lens.setPointerCapture(e.pointerId)
  const r = lens.getBoundingClientRect()
  if (lensLeft === null) {
    lensLeft = r.left
    lensTop = r.top
    lens.style.right = 'auto'
    lens.style.bottom = 'auto'
    lens.style.left = `${lensLeft}px`
    lens.style.top = `${lensTop}px`
  }
  lensOffsetX = e.clientX - lensLeft
  lensOffsetY = e.clientY - lensTop
  wake(20)
})

lens.addEventListener('pointermove', (e) => {
  if (!lensDrag) return
  lensLeft = Math.min(window.innerWidth - lens.offsetWidth - 8, Math.max(8, e.clientX - lensOffsetX))
  lensTop = Math.min(window.innerHeight - lens.offsetHeight - 8, Math.max(8, e.clientY - lensOffsetY))
  lens.style.left = `${lensLeft}px`
  lens.style.top = `${lensTop}px`
  wake(10)
})

const endLensDrag = () => { lensDrag = false }
lens.addEventListener('pointerup', endLensDrag)
lens.addEventListener('pointercancel', endLensDrag)

// Track pointer for directional specular highlights
window.addEventListener('pointermove', (e) => {
  optics.pointerX = e.clientX
  optics.pointerY = e.clientY
  wake(8)
})

window.addEventListener('resize', syncBackdropTexture)
window.addEventListener('scroll', () => wake(12), { passive: true })

initWebGL2()
syncBackdropTexture()
selectTab(tabBtns[0], true)
startLoop()
