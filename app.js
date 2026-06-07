// --- STATE & CONFIGURATION ---
const OFFSCREEN_W = 240;
const OFFSCREEN_H = 180;

const config = {
  sensitivity: 120,       // Max pixel distance to connect (800x600 canvas space)
  glowIntensity: 1.0,     // Scaling factor for OpenCV blur kernel
  cameraOpacity: 1.0,     // Opacity of the background webcam feed (default 100%)
  sparkFrequency: 0.3,    // Probability of spawning sparks along the arc per frame
};

const state = {
  isOpenCvLoaded: false,
  isMediaPipeLoaded: false,
  isCameraReady: false,
  useOpenCvFallback: false, // Flag to fall back to vanilla canvas if OpenCV errors
  audioEnabled: false,
};

// Tracking and History
let latestResults = null;
let handsHistory = {}; // Format: { "Left": [ {x, y, z}, ... ], "Right": [ ... ] }
let lastTrackingTime = Date.now();

// Simulation collections
let connections = {};
let particles = [];
let shockwaves = [];

// DOM Elements
let video, displayCanvas, displayCtx;
let electricCanvas, electricCtx;
let handCanvas, handCtx;
let tempElectricCanvas, tempElectricCtx;
let tempHandCanvas, tempHandCtx;

// --- OPENCV MAT PRE-ALLOCATIONS ---
let srcMat, glowMat, trailMat;
let handMat, grayHandMat, edgeHandMat, edgeGlowMat;

// --- AUDIO SYNTHESIS STATE ---
let audioCtx = null;
let humOscillator = null;
let humGain = null;
let noiseNode = null;
let noiseGain = null;
let noiseFilter = null;
let noiseBuffer = null;

// --- INITIALIZATION ---

window.addEventListener('DOMContentLoaded', () => {
  setupCanvases();
  setupUI();
  initMediaPipe();
});

function setupCanvases() {
  displayCanvas = document.getElementById('displayCanvas');
  displayCtx = displayCanvas.getContext('2d');
  
  // Resize handler
  resizeCanvas();
  window.addEventListener('resize', resizeCanvas);

  // Setup offscreen simulation canvases (fixed at 320x240 for high-perf OpenCV)
  const W = OFFSCREEN_W;
  const H = OFFSCREEN_H;

  electricCanvas = document.createElement('canvas');
  electricCanvas.width = W;
  electricCanvas.height = H;
  electricCtx = electricCanvas.getContext('2d');

  handCanvas = document.createElement('canvas');
  handCanvas.width = W;
  handCanvas.height = H;
  handCtx = handCanvas.getContext('2d');

  tempElectricCanvas = document.createElement('canvas');
  tempElectricCanvas.width = W;
  tempElectricCanvas.height = H;
  tempElectricCtx = tempElectricCanvas.getContext('2d');

  tempHandCanvas = document.createElement('canvas');
  tempHandCanvas.width = W;
  tempHandCanvas.height = H;
  tempHandCtx = tempHandCanvas.getContext('2d');
}

function resizeCanvas() {
  displayCanvas.width = window.innerWidth;
  displayCanvas.height = window.innerHeight;
}

function setupUI() {
  // Bind inputs to config and update display values
  const sensitivitySlider = document.getElementById('sensitivitySlider');
  const sensitivityVal = document.getElementById('sensitivityVal');
  sensitivitySlider.addEventListener('input', (e) => {
    config.sensitivity = parseInt(e.target.value);
    sensitivityVal.textContent = config.sensitivity + 'px';
  });

  const glowSlider = document.getElementById('glowSlider');
  const glowVal = document.getElementById('glowVal');
  glowSlider.addEventListener('input', (e) => {
    config.glowIntensity = parseFloat(e.target.value);
    glowVal.textContent = config.glowIntensity.toFixed(1);
  });

  const cameraOpacitySlider = document.getElementById('cameraOpacitySlider');
  const cameraOpacityVal = document.getElementById('cameraOpacityVal');
  cameraOpacitySlider.addEventListener('input', (e) => {
    config.cameraOpacity = parseInt(e.target.value) / 100;
    cameraOpacityVal.textContent = e.target.value + '%';
  });

  // Enable audio context on any user click
  window.addEventListener('click', toggleAudio);
}

function updateLoadingBar() {
  let progress = 0;
  if (state.isMediaPipeLoaded) progress += 33.3;
  if (state.isOpenCvLoaded) progress += 33.3;
  if (state.isCameraReady) progress += 33.4;

  const bar = document.getElementById('loadingBar');
  if (bar) bar.style.width = progress + '%';

  if (progress >= 99.9) {
    setTimeout(() => {
      const startBtn = document.getElementById('startBtn');
      const loadingTitle = document.querySelector('.loading-title');
      const barContainer = document.querySelector('.loading-bar-container');
      
      if (loadingTitle) loadingTitle.textContent = 'VOLT SYNC READY';
      if (barContainer) barContainer.style.display = 'none';
      
      // Hide individual steps to keep card clean
      document.querySelectorAll('.loading-step').forEach(step => step.style.display = 'none');
      
      if (startBtn) {
        startBtn.style.display = 'block';
        startBtn.onclick = (e) => {
          e.stopPropagation(); // Prevent duplicate trigger from window click listener
          
          // Initialize/resume audio contexts
          toggleAudio();
          
          // Hide loading screen
          const overlay = document.getElementById('loadingOverlay');
          if (overlay) overlay.classList.add('hidden');
          
          // Activate HUD indicators
          const statusText = document.querySelector('#systemStatus .status-text');
          if (statusText) statusText.textContent = 'SYSTEM: ACTIVE';
          
          const tip = document.getElementById('interactionTip');
          if (tip) tip.classList.add('visible');
        };
      }
    }, 600);
  }
}

// --- MEDIAPIPE INITIALIZATION ---
let hands;
function initMediaPipe() {
  try {
    const step = document.getElementById('loadingStep1');
    step.querySelector('.step-status').textContent = 'Loading...';
    step.querySelector('.step-status').classList.add('loading');

    hands = new Hands({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
    });

    hands.setOptions({
      maxNumHands: 2,
      modelComplexity: 0,
      minDetectionConfidence: 0.6,
      minTrackingConfidence: 0.6
    });

    hands.onResults(onTrackingResults);

    state.isMediaPipeLoaded = true;
    step.querySelector('.step-status').textContent = 'Ready';
    step.querySelector('.step-status').classList.remove('loading');
    step.querySelector('.step-status').classList.add('success');
    updateLoadingBar();
    
    // Now trigger webcam setup
    initWebcam();
  } catch (err) {
    console.error("Error loading MediaPipe:", err);
    document.getElementById('loadingStep1').querySelector('.step-status').textContent = 'Failed';
  }
}

async function initWebcam() {
  const step = document.getElementById('loadingStep3');
  const statusEl = step.querySelector('.step-status');
  statusEl.textContent = 'Connecting...';
  statusEl.className = 'step-status loading';

  // Remove existing retry widgets if any
  const oldRetry = document.getElementById('cameraRetryBtn');
  if (oldRetry) oldRetry.remove();

  const oldHelp = document.getElementById('cameraHelpText');
  if (oldHelp) oldHelp.remove();

  video = document.getElementById('webcamVideo');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        facingMode: 'user'
      },
      audio: false
    });
    
    video.srcObject = stream;
    video.onloadedmetadata = () => {
      video.play();
      state.isCameraReady = true;
      statusEl.textContent = 'Ready';
      statusEl.className = 'step-status success';
      updateLoadingBar();
      
      // Start background tracking and animation loop
      startLoops();
    };
  } catch (err) {
    console.error("Webcam access error:", err);
    statusEl.textContent = 'Access Blocked';
    statusEl.className = 'step-status error';
    
    // Create help text explaining browser permission or DroidCam issues
    const helpText = document.createElement('p');
    helpText.id = 'cameraHelpText';
    helpText.style.fontSize = '0.78rem';
    helpText.style.color = '#f87171';
    helpText.style.marginTop = '12px';
    helpText.style.lineHeight = '1.45';
    helpText.style.textAlign = 'left';
    helpText.innerHTML = `<strong>Camera Connection Blocked:</strong><br>
      • Click the camera lock icon in the browser URL bar to allow access.<br>
      • If utilizing DroidCam, verify that both phone client and PC host app are running.<br>
      • Check that other video capture software is fully closed.`;
    
    step.parentNode.appendChild(helpText);

    // Create retry button
    const retryBtn = document.createElement('button');
    retryBtn.id = 'cameraRetryBtn';
    retryBtn.className = 'start-btn';
    retryBtn.style.marginTop = '16px';
    retryBtn.style.borderColor = 'rgba(248, 113, 113, 0.6)';
    retryBtn.style.background = 'rgba(248, 113, 113, 0.15)';
    retryBtn.style.boxShadow = '0 0 15px rgba(248, 113, 113, 0.2)';
    retryBtn.textContent = 'RETRY CAMERA ACCESS';
    retryBtn.onclick = initWebcam;
    
    step.parentNode.appendChild(retryBtn);
  }
}

// --- OPENCV READY HANDLER ---
window.onOpenCvLoaded = function() {
  const step = document.getElementById('loadingStep2');
  if (step) {
    step.querySelector('.step-status').textContent = 'Ready';
    step.querySelector('.step-status').classList.add('success');
  }

  try {
    const W = OFFSCREEN_W;
    const H = OFFSCREEN_H;
    
    // Allocate OpenCV Mat structures
    srcMat = new cv.Mat(H, W, cv.CV_8UC4);
    glowMat = new cv.Mat(H, W, cv.CV_8UC4);
    
    trailMat = new cv.Mat(H, W, cv.CV_8UC4);
    trailMat.setTo(new cv.Scalar(0, 0, 0, 0)); // Start fully clear
    
    handMat = new cv.Mat(H, W, cv.CV_8UC4);
    grayHandMat = new cv.Mat(H, W, cv.CV_8UC4);
    edgeHandMat = new cv.Mat(H, W, cv.CV_8UC4);
    edgeGlowMat = new cv.Mat(H, W, cv.CV_8UC4);

    state.isOpenCvLoaded = true;
    updateLoadingBar();
  } catch (err) {
    console.error("OpenCV init failed, falling back to Canvas filter effects:", err);
    state.useOpenCvFallback = true;
    state.isOpenCvLoaded = true;
    updateLoadingBar();
  }
};

// --- RUN LOOPS ---
function startLoops() {
  // 1. Separate tracking loop (capped at ~30 FPS to save CPU)
  async function runTracking() {
    if (video.readyState >= 2) {
      await hands.send({ image: video });
    }
    setTimeout(runTracking, 1000 / 30);
  }
  runTracking();

  // 2. High performance drawing loop (60 FPS)
  requestAnimationFrame(animationLoop);
}

function onTrackingResults(results) {
  latestResults = results;
  lastTrackingTime = Date.now();
}

function isFingerExtended(hand, fingerType) {
  const wrist = hand[0];
  
  const getDist = (p1, p2) => {
    const dx = p1.x - p2.x;
    const dy = p1.y - p2.y;
    return Math.sqrt(dx * dx + dy * dy);
  };

  if (fingerType === 'thumb') {
    // Thumb is extended if the tip (4) is further from the index base (5) than the thumb knuckle (2) is
    const dTip = getDist(hand[4], hand[5]);
    const dKnuckle = getDist(hand[2], hand[5]);
    return dTip > dKnuckle;
  }
  
  // Map finger type to landmarks: [tip, pip]
  const fingerMap = {
    'index': [8, 6],
    'middle': [12, 10],
    'ring': [16, 14],
    'pinky': [20, 18]
  };
  
  const [tipIdx, pipIdx] = fingerMap[fingerType];
  
  // Tip is further from wrist than PIP joint (knuckle)
  const dTip = getDist(hand[tipIdx], wrist);
  const dPip = getDist(hand[pipIdx], wrist);
  
  return dTip > dPip;
}

// --- SMOOTHING & PHYSICS ---

// Apply Exponential Moving Average (EMA) to fingertips at 60 FPS
function updateSmoothedFingers() {
  const activeLabels = new Set();
  
  // Timeout tracking if predictions freeze
  if (Date.now() - lastTrackingTime > 1000) {
    latestResults = null;
  }

  if (latestResults && latestResults.multiHandLandmarks) {
    for (let i = 0; i < latestResults.multiHandLandmarks.length; i++) {
      const rawLandmarks = latestResults.multiHandLandmarks[i];
      const label = latestResults.multiHandedness[i].label; // "Left" or "Right"
      activeLabels.add(label);

      if (!handsHistory[label]) {
        // Initialize position
        handsHistory[label] = rawLandmarks.map(pt => ({
          x: 1 - pt.x, // Mirror coordinate for natural UI
          y: pt.y,
          z: pt.z
        }));
      } else {
        // Linear interpolation toward target
        const alpha = 0.75; // Snappy tracking, smooth filter
        for (let j = 0; j < 21; j++) {
          const historyPt = handsHistory[label][j];
          const targetX = 1 - rawLandmarks[j].x;
          const targetY = rawLandmarks[j].y;
          const targetZ = rawLandmarks[j].z;

          historyPt.x += (targetX - historyPt.x) * alpha;
          historyPt.y += (targetY - historyPt.y) * alpha;
          historyPt.z += (targetZ - historyPt.z) * alpha;
        }
      }
    }
  }

  // Remove missing hands
  for (const label in handsHistory) {
    if (!activeLabels.has(label)) {
      delete handsHistory[label];
    }
  }
}

// --- PROCEDURAL LIGHTNING SYSTEM ---

function generateLightningPath(ptA, ptB, instability, generations = 6) {
  const points = [{ ...ptA }, { ...ptB }];
  const dx = ptB.x - ptA.x;
  const dy = ptB.y - ptA.y;
  const distance = Math.sqrt(dx * dx + dy * dy);
  
  let displacement = Math.min(32, distance * 0.12) * instability;

  for (let g = 0; g < generations; g++) {
    const nextPoints = [points[0]];
    for (let i = 0; i < points.length - 1; i++) {
      const p1 = points[i];
      const p2 = points[i + 1];

      const mid = {
        x: (p1.x + p2.x) / 2,
        y: (p1.y + p2.y) / 2
      };

      const segDx = p2.x - p1.x;
      const segDy = p2.y - p1.y;
      const len = Math.sqrt(segDx * segDx + segDy * segDy);

      if (len > 3) {
        const px = -segDy / len;
        const py = segDx / len;

        const sign = Math.random() < 0.5 ? -1 : 1;
        const randVal = Math.pow(Math.random(), 1.5) * sign;
        const wobble = Math.sin(Date.now() * 0.04 + i * 0.6) * 0.35;
        const dispVal = (wobble + randVal * 1.8) * displacement;

        mid.x += px * dispVal;
        mid.y += py * dispVal;
      }

      nextPoints.push(mid);
      nextPoints.push(p2);
    }
    points.length = 0;
    points.push(...nextPoints);
    displacement *= 0.45;
  }
  return points;
}

function drawLightningArc(ctx, path, state, isPrimary = true) {
  if (path.length < 2) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const opacityScale = state === 'stretching' ? 0.6 : 1.0;

  if (isPrimary) {
    // 1. Diffuse violet/indigo thermal plasma sheath (offset slightly to simulate convection air distortion)
    ctx.beginPath();
    const offsetEnvX = (Math.random() - 0.5) * 1.6;
    const offsetEnvY = (Math.random() - 0.5) * 1.6;
    ctx.moveTo(path[0].x + offsetEnvX, path[0].y + offsetEnvY);
    for (let i = 1; i < path.length; i++) {
      ctx.lineTo(path[i].x + offsetEnvX, path[i].y + offsetEnvY);
    }
    ctx.strokeStyle = `rgba(168, 85, 247, ${0.18 * opacityScale})`;
    ctx.lineWidth = 15;
    ctx.stroke();

    // 2. Inner vibrant electric cyan ionization layer
    ctx.beginPath();
    const offsetCyanX = (Math.random() - 0.5) * 0.8;
    const offsetCyanY = (Math.random() - 0.5) * 0.8;
    ctx.moveTo(path[0].x + offsetCyanX, path[0].y + offsetCyanY);
    for (let i = 1; i < path.length; i++) {
      ctx.lineTo(path[i].x + offsetCyanX, path[i].y + offsetCyanY);
    }
    ctx.strokeStyle = `rgba(56, 189, 248, ${0.45 * opacityScale})`;
    ctx.lineWidth = 4.8;
    ctx.stroke();

    // 3. Crisp white-hot electric core filament (extremely thin and jagged)
    ctx.beginPath();
    ctx.moveTo(path[0].x, path[0].y);
    for (let i = 1; i < path.length; i++) {
      ctx.lineTo(path[i].x, path[i].y);
    }
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.95 * opacityScale})`;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  } else {
    // Secondary plasma filament wrapping around the main arc
    ctx.beginPath();
    ctx.moveTo(path[0].x, path[0].y);
    for (let i = 1; i < path.length; i++) {
      const phase = Date.now() * 0.05 + i * 0.5;
      const offX = Math.sin(phase) * 1.8;
      const offY = Math.cos(phase) * 1.8;
      ctx.lineTo(path[i].x + offX, path[i].y + offY);
    }
    ctx.strokeStyle = `rgba(6, 182, 212, ${0.35 * opacityScale})`;
    ctx.lineWidth = 2.0;
    ctx.stroke();
    
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.7 * opacityScale})`;
    ctx.lineWidth = 0.6;
    ctx.stroke();
  }

  // 4. Branching fractal discharge leaders shooting out
  if (isPrimary && (state === 'active' || state === 'stretching')) {
    const branchProb = state === 'stretching' ? 0.22 : 0.12;
    for (let i = 4; i < path.length - 4; i += 5) {
      if (Math.random() < branchProb) {
        const startPt = path[i];
        const nextPt = path[i+1];
        const dx = nextPt.x - startPt.x;
        const dy = nextPt.y - startPt.y;
        
        const angle = Math.atan2(dy, dx) + (Math.random() - 0.5) * Math.PI * 1.2;
        const len = (Math.random() * 20 + 8) * (state === 'stretching' ? 1.6 : 1.0);
        
        const endPt = {
          x: startPt.x + Math.cos(angle) * len,
          y: startPt.y + Math.sin(angle) * len
        };

        const branchPath = generateLightningPath(startPt, endPt, 0.85, 4);
        
        ctx.beginPath();
        ctx.moveTo(branchPath[0].x, branchPath[0].y);
        for (let j = 1; j < branchPath.length; j++) {
          ctx.lineTo(branchPath[j].x, branchPath[j].y);
        }
        
        // Taper branch leader: violet to cyan to white-hot at the tip
        ctx.strokeStyle = 'rgba(168, 85, 247, 0.45)';
        ctx.lineWidth = 1.8;
        ctx.stroke();
        
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.7)';
        ctx.lineWidth = 0.9;
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.lineWidth = 0.4;
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

function drawStaticFingertip(ctx, x, y, id) {
  ctx.save();
  
  // High-frequency electric flicker
  const flicker = 0.85 + Math.random() * 0.25;
  
  // 1. Soft volumetric violet outer halo
  const outerGlow = ctx.createRadialGradient(x, y, 0, x, y, 14 * flicker);
  outerGlow.addColorStop(0, 'rgba(168, 85, 247, 0.45)');
  outerGlow.addColorStop(0.5, 'rgba(168, 85, 247, 0.15)');
  outerGlow.addColorStop(1, 'rgba(168, 85, 247, 0)');
  ctx.fillStyle = outerGlow;
  ctx.beginPath();
  ctx.arc(x, y, 14 * flicker, 0, Math.PI * 2);
  ctx.fill();

  // 2. Cyan ionization aura
  const innerGlow = ctx.createRadialGradient(x, y, 0, x, y, 6 * flicker);
  innerGlow.addColorStop(0, 'rgba(56, 189, 248, 0.85)');
  innerGlow.addColorStop(0.6, 'rgba(56, 189, 248, 0.35)');
  innerGlow.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = innerGlow;
  ctx.beginPath();
  ctx.arc(x, y, 6 * flicker, 0, Math.PI * 2);
  ctx.fill();

  // 3. White-hot center potential core dot
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(x, y, 2.2 * flicker, 0, Math.PI * 2);
  ctx.fill();
  
  ctx.restore();
}

// --- PARTICLE SYSTEM ---

class Particle {
  constructor(x, y, vx, vy, color, size, decay, type = 'spark') {
    this.x = x;
    this.y = y;
    this.vx = vx;
    this.vy = vy;
    this.color = color; // RGB structure: {r, g, b}
    this.size = size;
    this.decay = decay;
    this.life = 1.0;
    this.type = type; // 'spark' or 'dust'
  }

  update() {
    this.x += this.vx;
    this.y += this.vy;

    if (this.type === 'spark') {
      this.vy += 0.04; // Gravity drift
      this.vx *= 0.97; // Friction
      this.vy *= 0.97;
    } else {
      // Dust floating noise
      this.vx += (Math.random() - 0.5) * 0.02;
      this.vy += (Math.random() - 0.5) * 0.02;
      this.vx *= 0.99;
      this.vy *= 0.99;
    }

    this.life -= this.decay;
    return this.life > 0;
  }

  draw(ctx) {
    ctx.save();
    if (this.type === 'spark') {
      ctx.fillStyle = `rgba(${this.color.r}, ${this.color.g}, ${this.color.b}, ${this.life})`;
      ctx.beginPath();
      ctx.arc(this.x, this.y, this.size * this.life, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = `rgba(${this.color.r}, ${this.color.g}, ${this.color.b}, ${this.life * 0.08})`;
      ctx.beginPath();
      ctx.arc(this.x, this.y, this.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

function spawnParticleBurst(x, y, count, color) {
  // Burst particles removed for clean electric-only style
}

// --- SHOCKWAVE SYSTEM ---

class Shockwave {
  constructor(x, y, type) {
    this.x = x;
    this.y = y;
    this.type = type; // 'touch' or 'snap'
    this.radius = 0;
    this.maxRadius = type === 'touch' ? 55 : 140;
    this.speed = type === 'touch' ? 4.5 : 3.2;
    this.opacity = 1.0;
  }

  update() {
    this.radius += this.speed;
    this.opacity = 1 - (this.radius / this.maxRadius);
    return this.radius < this.maxRadius;
  }

  draw(ctx) {
    ctx.save();
    ctx.strokeStyle = this.type === 'touch'
      ? `rgba(255, 255, 255, ${this.opacity * 0.7})`
      : `rgba(168, 85, 247, ${this.opacity * 0.45})`;
    ctx.lineWidth = this.type === 'touch' ? 1.5 : 3.5;
    ctx.beginPath();
    ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

// --- AUDIO HUM & SYNTH ---

function toggleAudio() {
  if (!audioCtx) {
    initAudio();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().then(() => {
      console.log("AudioContext resumed successfully.");
    }).catch(err => console.error("AudioContext resume failed:", err));
  }
}

function initAudio() {
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
    
    // 1. Sawtooth Oscillator (55Hz Base Hum)
    humOscillator = audioCtx.createOscillator();
    humOscillator.type = 'sawtooth';
    humOscillator.frequency.value = 55;
    
    // Warm lowpass filter to remove harsh highs
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 140;
    
    humGain = audioCtx.createGain();
    humGain.gain.setValueAtTime(0, audioCtx.currentTime);
    
    humOscillator.connect(filter);
    filter.connect(humGain);
    humGain.connect(audioCtx.destination);
    humOscillator.start();
    
    // 2. White Noise generator for crackling texture
    const bufferSize = 2 * audioCtx.sampleRate;
    noiseBuffer = audioCtx.createBuffer(1, bufferSize, audioCtx.sampleRate);
    const output = noiseBuffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      output[i] = Math.random() * 2 - 1;
    }
    
    const noiseSource = audioCtx.createBufferSource();
    noiseSource.buffer = noiseBuffer;
    noiseSource.loop = true;
    
    noiseFilter = audioCtx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.value = 1200;
    noiseFilter.Q.value = 6;
    
    noiseGain = audioCtx.createGain();
    noiseGain.gain.setValueAtTime(0, audioCtx.currentTime);
    
    noiseSource.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(audioCtx.destination);
    noiseSource.start();

    state.audioEnabled = true;

    // Update UI status
    const systemStatus = document.getElementById('systemStatus');
    if (systemStatus) {
      // Append audio status icon
      let audioIndicator = document.getElementById('audioIndicator');
      if (!audioIndicator) {
        audioIndicator = document.createElement('span');
        audioIndicator.id = 'audioIndicator';
        audioIndicator.style.marginLeft = '10px';
        audioIndicator.style.color = '#a855f7';
        audioIndicator.textContent = '(HUM ON)';
        systemStatus.appendChild(audioIndicator);
      }
    }
  } catch (err) {
    console.error("Audio initialization failed:", err);
  }
}

function updateAudioSynthesis(activeCount, avgDist) {
  if (!audioCtx || audioCtx.state === 'suspended') return;

  if (activeCount === 0) {
    humGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.15);
    noiseGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.15);
  } else {
    const intensity = Math.min(1.0, activeCount * 0.25);
    
    // Low frequency AC buzz
    const baseFreq = 50 + (180 - Math.min(180, avgDist)) * 0.4;
    humOscillator.frequency.setTargetAtTime(baseFreq, audioCtx.currentTime, 0.1);
    
    // Modulate hum volume slightly for organic movement
    const targetHumGain = 0.022 * intensity * (0.85 + Math.sin(Date.now() * 0.055) * 0.15);
    humGain.gain.setTargetAtTime(targetHumGain, audioCtx.currentTime, 0.1);
    
    // Rich hissing crackle (modulated noise gain + frequency)
    const targetNoiseGain = 0.08 * intensity * (0.4 + Math.random() * 0.6);
    noiseGain.gain.setTargetAtTime(targetNoiseGain, audioCtx.currentTime, 0.06);

    // Modulate bandpass frequency of continuous hiss based on distance (closer = higher pitch hiss)
    if (noiseFilter) {
      const filterFreq = 1400 + (2200 - Math.min(2200, avgDist * 8)) * 0.65 + (Math.random() - 0.5) * 350;
      noiseFilter.frequency.setTargetAtTime(Math.max(800, filterFreq), audioCtx.currentTime, 0.08);
    }
  }
}

function playSnapAudio() {
  if (!audioCtx || audioCtx.state === 'suspended' || !noiseBuffer) return;

  const now = audioCtx.currentTime;

  // 1. Lower frequency pop/snap (noise burst)
  const noiseSource = audioCtx.createBufferSource();
  noiseSource.buffer = noiseBuffer;
  
  const noiseFilterNode = audioCtx.createBiquadFilter();
  noiseFilterNode.type = 'bandpass';
  noiseFilterNode.frequency.setValueAtTime(1200, now);
  noiseFilterNode.frequency.exponentialRampToValueAtTime(200, now + 0.15);
  noiseFilterNode.Q.setValueAtTime(4, now);

  const noiseGainNode = audioCtx.createGain();
  noiseGainNode.gain.setValueAtTime(0.0, now);
  noiseGainNode.gain.linearRampToValueAtTime(1.2, now + 0.006);
  noiseGainNode.gain.exponentialRampToValueAtTime(0.01, now + 0.18);

  noiseSource.connect(noiseFilterNode);
  noiseFilterNode.connect(noiseGainNode);
  noiseGainNode.connect(audioCtx.destination);
  noiseSource.start(now);
  noiseSource.stop(now + 0.2);

  // 2. Heavy low-end thump (sawtooth sweep)
  const snapOsc = audioCtx.createOscillator();
  snapOsc.type = 'sawtooth';
  snapOsc.frequency.setValueAtTime(800, now);
  snapOsc.frequency.exponentialRampToValueAtTime(45, now + 0.12);

  const snapGain = audioCtx.createGain();
  snapGain.gain.setValueAtTime(0.0, now);
  snapGain.gain.linearRampToValueAtTime(0.55, now + 0.005);
  snapGain.gain.exponentialRampToValueAtTime(0.01, now + 0.14);

  const thumpFilter = audioCtx.createBiquadFilter();
  thumpFilter.type = 'lowpass';
  thumpFilter.frequency.setValueAtTime(350, now);

  snapOsc.connect(thumpFilter);
  thumpFilter.connect(snapGain);
  snapGain.connect(audioCtx.destination);
  
  snapOsc.start(now);
  snapOsc.stop(now + 0.15);
}

function playZapAudio() {
  if (!audioCtx || audioCtx.state === 'suspended' || !noiseBuffer) return;

  const now = audioCtx.currentTime;

  // 1. Sharp white-hot electric sizzle (noise burst)
  const noiseSource = audioCtx.createBufferSource();
  noiseSource.buffer = noiseBuffer;
  
  const noiseFilterNode = audioCtx.createBiquadFilter();
  noiseFilterNode.type = 'highpass';
  noiseFilterNode.frequency.setValueAtTime(3000, now);
  noiseFilterNode.frequency.exponentialRampToValueAtTime(1200, now + 0.12);

  const noiseGainNode = audioCtx.createGain();
  noiseGainNode.gain.setValueAtTime(0.0, now);
  noiseGainNode.gain.linearRampToValueAtTime(1.4, now + 0.005);
  noiseGainNode.gain.exponentialRampToValueAtTime(0.01, now + 0.12);

  noiseSource.connect(noiseFilterNode);
  noiseFilterNode.connect(noiseGainNode);
  noiseGainNode.connect(audioCtx.destination);
  noiseSource.start(now);
  noiseSource.stop(now + 0.15);

  // 2. High frequency transient spark spike (sawtooth/triangle)
  const sparkOsc = audioCtx.createOscillator();
  sparkOsc.type = 'triangle';
  sparkOsc.frequency.setValueAtTime(4000, now);
  sparkOsc.frequency.exponentialRampToValueAtTime(200, now + 0.05);

  const sparkGain = audioCtx.createGain();
  sparkGain.gain.setValueAtTime(0.0, now);
  sparkGain.gain.linearRampToValueAtTime(0.65, now + 0.003);
  sparkGain.gain.exponentialRampToValueAtTime(0.01, now + 0.05);

  sparkOsc.connect(sparkGain);
  sparkGain.connect(audioCtx.destination);
  sparkOsc.start(now);
  sparkOsc.stop(now + 0.06);
}

// --- HAND SILHOUETTE DRAWING ---

function drawHandSilhouette(ctx, hand) {
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const fingers = [
    [1, 2, 3, 4],     // Thumb
    [5, 6, 7, 8],     // Index
    [9, 10, 11, 12],  // Middle
    [13, 14, 15, 16], // Ring
    [17, 18, 19, 20]  // Pinky
  ];

  ctx.lineWidth = 18 * (OFFSCREEN_W / 800);
  fingers.forEach(finger => {
    ctx.beginPath();
    ctx.moveTo(hand[finger[0]].x * OFFSCREEN_W, hand[finger[0]].y * OFFSCREEN_H);
    for (let i = 1; i < finger.length; i++) {
      ctx.lineTo(hand[finger[i]].x * OFFSCREEN_W, hand[finger[i]].y * OFFSCREEN_H);
    }
    ctx.stroke();
  });

  // Palm Polygon
  const palm = [0, 1, 5, 9, 13, 17];
  ctx.beginPath();
  ctx.moveTo(hand[palm[0]].x * OFFSCREEN_W, hand[palm[0]].y * OFFSCREEN_H);
  for (let i = 1; i < palm.length; i++) {
    ctx.lineTo(hand[palm[i]].x * OFFSCREEN_W, hand[palm[i]].y * OFFSCREEN_H);
  }
  ctx.closePath();
  ctx.fill();
}

// --- MAIN ANIMATION & PROCESSING LOOP ---

function animationLoop() {
  // 1. Smooth the raw hand coordinate changes at 60 FPS
  updateSmoothedFingers();

  // Clear offscreen canvases
  electricCtx.clearRect(0, 0, OFFSCREEN_W, OFFSCREEN_H);
  handCtx.clearRect(0, 0, OFFSCREEN_W, OFFSCREEN_H);

  // 2. Gather active fingertips: Thumb (4), Index (8), Middle (12), Ring (16), Pinky (20)
  const activeTips = [];
  for (const label in handsHistory) {
    const hand = handsHistory[label];
    
    if (isFingerExtended(hand, 'thumb')) {
      activeTips.push({ id: `${label}_thumb`, pos: hand[4], label, type: 'thumb' });
    }
    if (isFingerExtended(hand, 'index')) {
      activeTips.push({ id: `${label}_index`, pos: hand[8], label, type: 'index' });
    }
    if (isFingerExtended(hand, 'middle')) {
      activeTips.push({ id: `${label}_middle`, pos: hand[12], label, type: 'middle' });
    }
    if (isFingerExtended(hand, 'ring')) {
      activeTips.push({ id: `${label}_ring`, pos: hand[16], label, type: 'ring' });
    }
    if (isFingerExtended(hand, 'pinky')) {
      activeTips.push({ id: `${label}_pinky`, pos: hand[20], label, type: 'pinky' });
    }
  }

  // Draw static electric current points on all active fingertips on the offscreen canvas
  activeTips.forEach(tip => {
    drawStaticFingertip(electricCtx, tip.pos.x * OFFSCREEN_W, tip.pos.y * OFFSCREEN_H, tip.id);
  });

  // Handle system status message updates
  const systemStatus = document.getElementById('systemStatus');
  if (systemStatus && state.isCameraReady) {
    const count = Object.keys(handsHistory).length;
    const dot = systemStatus.querySelector('.status-dot');
    const text = systemStatus.querySelector('.status-text');
    
    if (count === 0) {
      dot.className = 'status-dot';
      text.textContent = 'SYSTEM: NO HANDS';
    } else {
      dot.className = 'status-dot pulsing';
      text.textContent = `SYSTEM: TRACKING (${count} ${count === 1 ? 'HAND' : 'HANDS'})`;
    }
  }

  // 3. Process Connection State Machine
  const activeTipIds = new Set(activeTips.map(t => t.id));
  
  // Snap lingering connections if hand lost
  for (const key in connections) {
    const conn = connections[key];
    if (!activeTipIds.has(conn.idA) || !activeTipIds.has(conn.idB)) {
      const midX = (conn.ptA.x + conn.ptB.x) / 2 * OFFSCREEN_W;
      const midY = (conn.ptA.y + conn.ptB.y) / 2 * OFFSCREEN_H;
      spawnParticleBurst(midX, midY, 10, { r: 168, g: 85, b: 247 });
      delete connections[key];
    }
  }

  // Check distances between all pairs of fingertips
  const touchThreshold = config.sensitivity * 0.35; // e.g. 42px (when fingers touch/wires meet)
  const snapDistance = config.sensitivity * 1.45; // e.g. 174px
  let connectionDistancesSum = 0;
  let connectionCount = 0;

  for (let i = 0; i < activeTips.length; i++) {
    for (let j = i + 1; j < activeTips.length; j++) {
      const tipA = activeTips[i];
      const tipB = activeTips[j];

      const dx = (tipA.pos.x - tipB.pos.x) * 800;
      const dy = (tipA.pos.y - tipB.pos.y) * 600;
      const dist = Math.sqrt(dx * dx + dy * dy);

      const key = [tipA.id, tipB.id].sort().join('+');

      if (dist < touchThreshold) {
        // Trigger a Touch Pulse / Shockwave if new connection established
        if (!connections[key]) {
          const midX = (tipA.pos.x + tipB.pos.x) / 2 * displayCanvas.width;
          const midY = (tipA.pos.y + tipB.pos.y) / 2 * displayCanvas.height;
          shockwaves.push(new Shockwave(midX, midY, 'touch'));
          spawnParticleBurst((tipA.pos.x + tipB.pos.x) / 2 * OFFSCREEN_W, (tipA.pos.y + tipB.pos.y) / 2 * OFFSCREEN_H, 8, { r: 255, g: 255, b: 255 });
          playZapAudio();
        }

        connections[key] = {
          idA: tipA.id,
          idB: tipB.id,
          ptA: tipA.pos,
          ptB: tipB.pos,
          state: 'active',
          opacity: 1.0,
          instability: 0.22,
          lastDist: dist
        };

        connectionDistancesSum += dist;
        connectionCount++;
      } 
      else if (connections[key]) {
        // Connection is stretching / tearing from touchThreshold to snapDistance
        if (dist < snapDistance) {
          const stretchRatio = (dist - touchThreshold) / (snapDistance - touchThreshold);
          
          connections[key].ptA = tipA.pos;
          connections[key].ptB = tipB.pos;
          connections[key].state = 'stretching';
          // Flickering opacity
          connections[key].opacity = (1 - stretchRatio) * (0.35 + Math.random() * 0.65);
          connections[key].instability = 0.22 + stretchRatio * 0.98;
          connections[key].lastDist = dist;

          connectionDistancesSum += dist;
          connectionCount++;


        } 
        else {
          // Snap threshold reached: Snapping Connection
          const midX = (tipA.pos.x + tipB.pos.x) / 2;
          const midY = (tipA.pos.y + tipB.pos.y) / 2;
          
          // Trigger Snap Visual Shockwave & Audio snap
          shockwaves.push(new Shockwave(midX * displayCanvas.width, midY * displayCanvas.height, 'snap'));
          spawnParticleBurst(midX * OFFSCREEN_W, midY * OFFSCREEN_H, 24, { r: 216, g: 180, b: 254 });
          playSnapAudio();
          
          delete connections[key];
        }
      }
    }
  }

  // Update sound hum parameters
  const avgDist = connectionCount > 0 ? (connectionDistancesSum / connectionCount) : 0;
  updateAudioSynthesis(connectionCount, avgDist);

  // 4. Generate Lightning Paths and render to electric offscreen canvas
  for (const key in connections) {
    const conn = connections[key];
    
    // Generate Primary Arc
    const path1 = generateLightningPath(
      { x: conn.ptA.x * OFFSCREEN_W, y: conn.ptA.y * OFFSCREEN_H },
      { x: conn.ptB.x * OFFSCREEN_W, y: conn.ptB.y * OFFSCREEN_H },
      conn.instability
    );

    // Generate Secondary Filament Arc (more unstable, wrapping plasma)
    const path2 = generateLightningPath(
      { x: conn.ptA.x * OFFSCREEN_W, y: conn.ptA.y * OFFSCREEN_H },
      { x: conn.ptB.x * OFFSCREEN_W, y: conn.ptB.y * OFFSCREEN_H },
      conn.instability * 1.35,
      4
    );



    electricCtx.globalAlpha = conn.opacity;
    
    // Draw Primary Arc (thick purple/blue/white core)
    drawLightningArc(electricCtx, path1, conn.state, true);
    
    // Draw Secondary Filament (thin cyan wrapping discharge)
    drawLightningArc(electricCtx, path2, conn.state, false);
    
    electricCtx.globalAlpha = 1.0;
  }



  // --- 6. OPENCV POST-PROCESSING ---
  
  if (state.isOpenCvLoaded && !state.useOpenCvFallback) {
    try {
      // A. Glow post-processing on electricity + particles
      const electricData = electricCtx.getImageData(0, 0, OFFSCREEN_W, OFFSCREEN_H);
      srcMat.data.set(electricData.data);

      // Determine odd size Gaussian Blur kernel based on glow intensity slider
      let ksize = Math.round(11 * config.glowIntensity);
      if (ksize % 2 === 0) ksize++;
      ksize = Math.min(15, Math.max(5, ksize));

      cv.GaussianBlur(srcMat, glowMat, new cv.Size(ksize, ksize), 0, 0);

      // Accumulate glowMat into trailMat to create cinematic motion trails
      // Blends 65% current glow + 35% historic trailMat
      cv.addWeighted(glowMat, 0.65, trailMat, 0.35, 0, trailMat);
      cv.imshow(tempElectricCanvas, trailMat);

    } catch (err) {
      console.error("OpenCV processing exception, switching to canvas fallback:", err);
      state.useOpenCvFallback = true;
    }
  }

  // --- 7. DISPLAY CANVAS ASSEMBLY (RENDER LAYERS) ---

  // Clear main canvas
  displayCtx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);

  // LAYER 1: Subtle Color Webcam Feed
  if (state.isCameraReady && config.cameraOpacity > 0.0) {
    displayCtx.save();
    displayCtx.globalAlpha = config.cameraOpacity * 1.25; // Slightly boost opacity for color visibility
    displayCtx.filter = 'brightness(55%) contrast(105%)';
    
    // Mirror webcam feed
    displayCtx.translate(displayCanvas.width, 0);
    displayCtx.scale(-1, 1);
    displayCtx.drawImage(video, 0, 0, displayCanvas.width, displayCanvas.height);
    displayCtx.restore();
  }

  // LAYER 3: Electricity & Particle Trails
  displayCtx.save();
  displayCtx.globalCompositeOperation = 'screen';
  if (state.isOpenCvLoaded && !state.useOpenCvFallback) {
    // A. Draw OpenCV processed volumetric bloom & motion trails (blurred under-layer)
    displayCtx.drawImage(tempElectricCanvas, 0, 0, displayCanvas.width, displayCanvas.height);
    
    // B. Draw raw, sharp electricity & particles directly on top for crisp white-hot cores!
    displayCtx.drawImage(electricCanvas, 0, 0, displayCanvas.width, displayCanvas.height);
  } else {
    // Fallback: draw raw electricity and particles with standard shadow bloom
    displayCtx.shadowColor = 'rgba(168, 85, 247, 0.85)';
    displayCtx.shadowBlur = 20;
    displayCtx.drawImage(electricCanvas, 0, 0, displayCanvas.width, displayCanvas.height);
  }
  displayCtx.restore();

  // LAYER 4: Shockwave Pulses (rendered directly for pin-sharp lines)
  shockwaves = shockwaves.filter(sw => {
    const active = sw.update();
    if (active) {
      sw.draw(displayCtx);
    }
    return active;
  });

  // LAYER 5: Interactive Fingertip Energy Nodes
  activeTips.forEach(tip => {
    const x = tip.pos.x * displayCanvas.width;
    const y = tip.pos.y * displayCanvas.height;

    displayCtx.save();
    
    // Draw outer pulsing halo
    const haloSize = 10 + Math.sin(Date.now() * 0.015 + (tip.id.charCodeAt(0))) * 3.5;
    const grad = displayCtx.createRadialGradient(x, y, 1, x, y, haloSize);
    grad.addColorStop(0, 'rgba(216, 180, 254, 0.85)'); // Soft lavender
    grad.addColorStop(0.3, 'rgba(168, 85, 247, 0.45)'); // Purple glow
    grad.addColorStop(1, 'rgba(10, 5, 22, 0)');
    
    displayCtx.fillStyle = grad;
    displayCtx.beginPath();
    displayCtx.arc(x, y, haloSize, 0, Math.PI * 2);
    displayCtx.fill();

    // Draw white-hot center core
    displayCtx.fillStyle = '#ffffff';
    displayCtx.beginPath();
    displayCtx.arc(x, y, 2.5, 0, Math.PI * 2);
    displayCtx.fill();

    displayCtx.restore();
  });

  // Request next frame
  requestAnimationFrame(animationLoop);
}
