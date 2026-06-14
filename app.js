const ppk = new PPK2();

// DOM Element References
const logEl = document.getElementById('logs');
const stateDisplay = document.getElementById('stat-state');
const currentDisplay = document.getElementById('stat-current');
const uiControls = document.getElementById('ui-controls');

// Canvas Context Setup
const canvas = document.getElementById('plot');
const ctx = canvas.getContext('2d');
const logicCanvas = document.getElementById('logic-plot');
const lctx = logicCanvas.getContext('2d');

// Application State
let plotWindowSize = 1000;
let plotData = new Float32Array(plotWindowSize);
let logicData = new Uint8Array(plotWindowSize);
let plotIdx = 0;
let totalSamples = 0;
let isMeasuring = false;
let isStoppingPhase = false;

// Data Logging Storage
let csvLogUA = [];
let csvLogBits = [];

/**
 * Adjusts canvas resolution to match its CSS display size.
 */
function resizeCanvas() {
	canvas.width = canvas.parentElement.clientWidth;
	canvas.height = canvas.parentElement.clientHeight;
	logicCanvas.width = logicCanvas.parentElement.clientWidth;
	logicCanvas.height = logicCanvas.parentElement.clientHeight;
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

/**
 * Appends a timestamped message to the UI log.
 */
function log(msg) {
	logEl.innerHTML += `<div>[${new Date().toLocaleTimeString()}] ${msg}</div>`;
	logEl.scrollTop = logEl.scrollHeight;
}

/**
 * Formats microamp values for display, switching to milliamps if appropriate.
 */
function formatCurrent(uA) {
	return uA < 1000 ? `${uA.toFixed(2)} µA` : `${(uA / 1000).toFixed(2)} mA`;
}

// Hardware Connection Initialization
document.getElementById('btn-connect').onclick = async () => {
	try {
		await ppk.connect();
		log("Connected & Metadata Parsed.");
		uiControls.style.pointerEvents = 'auto';
		uiControls.style.opacity = '1';
		document.getElementById('btn-connect').disabled = true;
		stateDisplay.innerText = "Idle";

		await ppk.setMode(document.getElementById('sel-mode').value);
		setVdd();
	} catch (e) {
		log("Connection failed: " + e.message);
	}
};

// Mode Selection Handler
document.getElementById('sel-mode').onchange = async (e) => {
	await ppk.setMode(e.target.value);
	log(`Mode set to: ${e.target.value}`);
};

// VDD Control Handler
document.getElementById('btn-set-vdd').onclick = setVdd;
async function setVdd() {
	const mv = parseInt(document.getElementById('input-vdd').value);
	await ppk.setVdd(mv);
	log(`VDD set to ${ppk.currentVdd} mV`);
}

// Device Power Toggle
const btnPower = document.getElementById('toggle-power');
btnPower.onclick = async () => {
	const isOff = btnPower.classList.contains('off');
	await ppk.setDutPower(isOff);
	if (isOff) {
		btnPower.classList.replace('off', 'on');
		btnPower.innerText = "DUT Enabled";
		log("DUT Enable ON");
	} else {
		btnPower.classList.replace('on', 'off');
		btnPower.innerText = "DUT Disabled";
		log("DUT Enable OFF");
	}
};

// Sampling Configuration Bindings
document.getElementById('sel-rate').onchange = (e) => { ppk.targetRate = parseInt(e.target.value); };
document.getElementById('sel-method').onchange = (e) => { ppk.downsampleMethod = e.target.value; };

// Visualization Window Adjustment
document.getElementById('sel-window').onchange = (e) => {
	plotWindowSize = parseInt(e.target.value);
	plotData = new Float32Array(plotWindowSize);
	logicData = new Uint8Array(plotWindowSize);
	plotIdx = 0;
};

/**
 * Gracefully halts the measurement process and resets UI states.
 */
async function stopMeasurement() {
	isStoppingPhase = true;
	const btnMeasure = document.getElementById('toggle-measure');
	btnMeasure.innerText = "Stopping...";
	btnMeasure.disabled = true; 
	stateDisplay.innerText = "Stopping...";

	const showStopData = document.getElementById('chk-display-stopping').checked;
	if (!showStopData) {
		isMeasuring = false;
	}

	await ppk.stopMeasuring();

	isMeasuring = false;
	isStoppingPhase = false;

	btnMeasure.classList.replace('on', 'off');
	btnMeasure.innerText = "Start Measuring";
	btnMeasure.disabled = false;
	stateDisplay.innerText = "Idle";

	document.getElementById('sel-rate').disabled = false;
	document.getElementById('sel-method').disabled = false;
	log("Measurement stopped.");
}

// Start/Stop Measurement Toggle
const btnMeasure = document.getElementById('toggle-measure');
btnMeasure.onclick = async () => {
	if (isStoppingPhase) return;

	const isStopped = btnMeasure.classList.contains('off');

	if (isStopped) {
		btnMeasure.classList.replace('off', 'on');
		btnMeasure.innerText = "Stop Measuring";
		stateDisplay.innerText = "Measuring...";

		document.getElementById('sel-rate').disabled = true;
		document.getElementById('sel-method').disabled = true;

		plotData.fill(0);
		logicData.fill(0);
		plotIdx = 0;
		totalSamples = 0;
		isMeasuring = true;

		log(`Starting at ${ppk.targetRate} S/s (${ppk.downsampleMethod})`);

		const isLogging = document.getElementById('chk-csv').checked;
		if (isLogging) {
			document.getElementById('btn-dl-csv').disabled = false;
			document.getElementById('btn-clear-csv').disabled = false;
		}

		const autoStopLimit = parseInt(document.getElementById('input-autostop').value) || 0;

		ppk.startMeasuring((uA, bits) => {
			if (!isMeasuring) return;

			// Handle potentially dropped samples that return undefined current
			if (uA === undefined) {
				const lastLogic = plotIdx > 0 ? logicData[(plotIdx - 1) % plotWindowSize] : 0;
				plotData[plotIdx % plotWindowSize] = 0;
				logicData[plotIdx % plotWindowSize] = lastLogic;
				plotIdx++;
				totalSamples++;
				return;
			}

			plotData[plotIdx % plotWindowSize] = uA;
			logicData[plotIdx % plotWindowSize] = bits;

			if (isLogging) {
				csvLogUA.push(uA);
				csvLogBits.push(bits);
			}

			plotIdx++;
			totalSamples++;

			if (autoStopLimit > 0 && totalSamples >= autoStopLimit && !isStoppingPhase) {
				log(`Auto-stopped after ${totalSamples} samples.`);
				stopMeasurement();
			}
		});

	} else {
		await stopMeasurement();
	}
};

// Spike Filter Update Handlers
const updateSpikeFilter = () => {
	ppk.setSpikeFilter({
		alpha: parseFloat(document.getElementById('input-alpha').value),
		alpha5: parseFloat(document.getElementById('input-alpha5').value),
		samples: parseInt(document.getElementById('input-samples').value)
	});
};
document.getElementById('input-alpha').onchange = updateSpikeFilter;
document.getElementById('input-alpha5').onchange = updateSpikeFilter;
document.getElementById('input-samples').onchange = updateSpikeFilter;

// CSV Export Handlers
document.getElementById('btn-dl-csv').onclick = () => {
	if (csvLogUA.length === 0) return;

	let lines = ["Sample,Current(uA),D0,D1,D2,D3,D4,D5,D6,D7\n"];
	for (let i = 0; i < csvLogUA.length; i++) {
		const uA_str = csvLogUA[i].toFixed(4);
		const b = csvLogBits[i];
		lines.push(`${i},${uA_str},${b & 1},${(b >> 1) & 1},${(b >> 2) & 1},${(b >> 3) & 1},${(b >> 4) & 1},${(b >> 5) & 1},${(b >> 6) & 1},${(b >> 7) & 1}\n`);
	}
	const blob = new Blob(lines, { type: 'text/csv' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = `ppk2_data_${Date.now()}.csv`;
	a.click();
	URL.revokeObjectURL(url);
};

document.getElementById('btn-clear-csv').onclick = () => {
	csvLogUA = [];
	csvLogBits = [];
	log("CSV data cleared.");
};

// Statistical Display Updates
setInterval(() => {
	if (plotIdx === 0 || !isMeasuring) return;

	const current_uA = plotData[(plotIdx - 1) % plotWindowSize];
	currentDisplay.innerText = formatCurrent(current_uA);

	const len = Math.min(plotIdx, plotWindowSize);
	let sum = 0, max = 0;

	for (let i = 0; i < len; i++) {
		const val = plotData[i];
		sum += val;
		if (val > max) max = val;
	}

	const avg = sum / len;
	const dt = 1.0 / ppk.targetRate;
	const charge_uAs = sum * dt;
	const charge_C = charge_uAs / 1000000.0;
	const charge_mAh = charge_C / 3.6;

	document.getElementById('stat-avg').innerText = `Avg: ${formatCurrent(avg)}`;
	document.getElementById('stat-max').innerText = `Max: ${formatCurrent(max)}`;
	document.getElementById('stat-charge-c').innerText = `${charge_C.toFixed(5)} C`;
	document.getElementById('stat-charge-mah').innerText = `${charge_mAh.toFixed(5)} mAh`;

}, 250);

// Render Loop for Analog and Logic Graphs
const LOGIC_COLORS = Array.from({length: 8}, (_, b) => `hsl(${b * 45}, 80%, 60%)`);
function drawPlot() {
	ctx.clearRect(0, 0, canvas.width, canvas.height);

	ctx.beginPath();
	ctx.strokeStyle = '#4CAF50';
	ctx.lineWidth = 2;

	let maxVal = 0.001;
	for (let i = 0; i < plotWindowSize; i++) {
		if (plotData[i] > maxVal) maxVal = plotData[i];
	}

	const currentDataIdx = plotIdx % plotWindowSize;

	for (let i = 0; i < plotWindowSize; i++) {
		const rawIdx = (currentDataIdx + i) % plotWindowSize;
		const val = plotData[rawIdx];
		const x = (i / plotWindowSize) * canvas.width;
		const y = canvas.height - (val / maxVal) * canvas.height * 0.9;

		if (i === 0) ctx.moveTo(x, y);
		else ctx.lineTo(x, y);
	}
	ctx.stroke();

	ctx.fillStyle = '#aaa';
	ctx.font = '12px monospace';
	ctx.fillText(`Scale Max: ${formatCurrent(maxVal)}`, 10, 20);

	lctx.clearRect(0, 0, logicCanvas.width, logicCanvas.height);
	const trackHeight = logicCanvas.height / 8;
	const gap = 2;

	lctx.lineWidth = 1;
	for (let b = 0; b < 8; b++) {
		lctx.beginPath();
		lctx.strokeStyle = LOGIC_COLORS[b];

		const yHigh = logicCanvas.height - (b * trackHeight + trackHeight - gap);
		const yLow = logicCanvas.height - (b * trackHeight + gap);

		let prevBit = null;
		for (let i = 0; i < plotWindowSize; i++) {
			const rawIdx = (currentDataIdx + i) % plotWindowSize;
			const bitVal = (logicData[rawIdx] >> b) & 1;
			const x = (i / plotWindowSize) * logicCanvas.width;
			const y = bitVal ? yHigh : yLow;

			if (i === 0) {
				lctx.moveTo(x, y);
			} else {
				if (bitVal !== prevBit) {
					lctx.lineTo(x, prevBit ? yHigh : yLow);
				}
				lctx.lineTo(x, y);
			}
			prevBit = bitVal;
		}
		lctx.stroke();

		lctx.fillStyle = '#fff';
		lctx.font = '10px monospace';
		lctx.fillText(`D${b}`, 2, yLow - 2);
	}

	requestAnimationFrame(drawPlot);
}
drawPlot();