/**
 * PPK2 WebSerial Driver
 */
const CMD = {
	TRIGGER_SET: 0x01,
	AVG_NUM_SET: 0x02,
	AVERAGE_START: 0x06,
	AVERAGE_STOP: 0x07,
	DEVICE_RUNNING_SET: 0x0c,
	REGULATOR_SET: 0x0d,
	SET_POWER_MODE: 0x11,
	GET_META_DATA: 0x19,
	RESET: 0x20
};

class PPK2 {
	constructor() {
		this.port = null;
		this.reader = null;
		this.isReading = false;
		this.isStopping = false;
		this.currentVdd = 1800;

		// Calibration modifier defaults
		this.modifiers = {
			R: [1031.64, 101.65, 10.15, 0.94, 0.043],
			GS: [1, 1, 1, 1, 1],
			GI: [1, 1, 1, 1, 1],
			O: [0, 0, 0, 0, 0],
			S: [0, 0, 0, 0, 0],
			I: [0, 0, 0, 0, 0],
			UG: [1, 1, 1, 1, 1]
		};

		// Spike filter and rolling average state
		this.spikeFilter = { alpha: 0.18, alpha5: 0.06, samples: 3 };
		this.rollingAvg = null; 
		this.rollingAvg4 = null; 
		this.prevRange = null;
		this.consecRangeSamples = 0; 
		this.afterSpike = 0;

		// Stream sequence tracking
		this.expectedCounter = null;

		// Sampling configuration
		this.targetRate = 100000;
		this.downsampleMethod = 'average'; // Accepts 'average' or 'point'
	}

	/**
	 * Prompts the user to select a serial port, opens the connection, 
	 * and retrieves the hardware calibration metadata.
	 */
	async connect() {
		this.port = await navigator.serial.requestPort();
		await this.port.open({ baudRate: 9600, bufferSize: 1048576 });
		await this.fetchMetadata();
	}

	/**
	 * Writes a command array to the serial port.
	 */
	async sendCmd(bytes) {
		if (!this.port || !this.port.writable) return;
		const writer = this.port.writable.getWriter();
		await writer.write(new Uint8Array(bytes));
		writer.releaseLock();
	}

	/**
	 * Requests and reads the calibration metadata from the device.
	 */
	async fetchMetadata() {
		await this.sendCmd([CMD.GET_META_DATA]);
		const reader = this.port.readable.getReader();
		const decoder = new TextDecoder();
		let metaStr = "";
		try {
			while (true) {
				const { value } = await reader.read();
				if (value) metaStr += decoder.decode(value, { stream: true });
				if (metaStr.includes("END")) break;
			}
		} finally {
			reader.releaseLock();
		}
		this._parseMetadata(metaStr);
	}

	/**
	 * Parses the metadata string into calibration modifiers, 
	 * handling missing or unrepresentable values gracefully.
	 */
	_parseMetadata(meta) {
		meta.split('\n').forEach(line => {
			let [key, valStr] = line.split(': ');
			if (!key || !valStr) return;

			key = key.trim().toUpperCase();
			valStr = valStr.replace('-nan', 'NaN');
			const val = parseFloat(valStr);

			const match = key.match(/([A-Z]+)(\d)/);
			if (match && this.modifiers[match[1]]) {
				if (!isNaN(val)) this.modifiers[match[1]][parseInt(match[2], 10)] = val;
			} else {
				this.modifiers[key] = isNaN(val) ? valStr : val;
			}
		});
	}

	/**
	 * Updates the internal spike filter configuration.
	 */
	setSpikeFilter(config) {
		this.spikeFilter = { ...this.spikeFilter, ...config };
	}

	/**
	 * Sets the power mode of the connected device.
	 */
	async setMode(mode) {
		const cmdArg = mode === "AMPERE" ? CMD.TRIGGER_SET : CMD.AVG_NUM_SET;
		await this.sendCmd([CMD.SET_POWER_MODE, cmdArg]);
	}

	/**
	 * Adjusts the voltage supplied to the device under test.
	 */
	async setVdd(mV) {
		this.currentVdd = Math.max(800, Math.min(5000, mV));
		const diff = this.currentVdd - 800 + 32;
		await this.sendCmd([CMD.REGULATOR_SET, 3 + Math.floor(diff / 256), diff % 256]);
	}

	/**
	 * Toggles power to the device under test.
	 */
	async setDutPower(isOn) {
		await this.sendCmd([CMD.DEVICE_RUNNING_SET, isOn ? CMD.TRIGGER_SET : CMD.NO_OP]);
	}

	/**
	 * Converts raw ADC values to microamps using calibration modifiers,
	 * applying a filter to smooth transitions between measurement ranges.
	 */
	_getAdcResult(range, adcValue) {
		const mod = this.modifiers;
		const resultWithoutGain = (adcValue - mod.O[range]) * (1.8 / 163840 / mod.R[range]);
		let adc = mod.UG[range] * (resultWithoutGain * (mod.GS[range] * resultWithoutGain + mod.GI[range]) + (mod.S[range] * (this.currentVdd / 1000) + mod.I[range]));

		const pAvg = this.rollingAvg, pAvg4 = this.rollingAvg4;
		const { alpha, alpha5, samples } = this.spikeFilter;

		this.rollingAvg = this.rollingAvg === null ? adc : (alpha * adc + (1 - alpha) * this.rollingAvg);
		this.rollingAvg4 = this.rollingAvg4 === null ? adc : (alpha5 * adc + (1 - alpha5) * this.rollingAvg4);

		if (this.prevRange === null) this.prevRange = range;

		if (this.prevRange !== range || this.afterSpike > 0) {
			if (this.prevRange !== range) {
				this.consecRangeSamples = 0;
				this.afterSpike = samples;
			} else {
				this.consecRangeSamples++;
			}
			if (range === 4) {
				if (this.consecRangeSamples < 2) {
					this.rollingAvg = pAvg;
					this.rollingAvg4 = pAvg4;
				}
				adc = this.rollingAvg4;
			} else {
				adc = this.rollingAvg;
			}
			this.afterSpike--;
		}
		this.prevRange = range;
		return adc * 1e6;
	}

	/**
	 * Initiates the continuous sampling loop, reads data from the serial buffer,
	 * applies decimation if configured, and passes results to the callback.
	 */
	async startMeasuring(onData) {
		this.expectedCounter = null;
		this.rollingAvg = null;
		this.rollingAvg4 = null;
		this.prevRange = null;

		// Flush the serial buffer of stale data from previous sessions
		if (this.port.readable) {
			const flushReader = this.port.readable.getReader();
			try {
				while (true) {
					const { value, done } = await Promise.race([
						flushReader.read(),
						new Promise(resolve => setTimeout(() => resolve({ done: true }), 50))
					]);
					if (done || !value) break;
				}
			} finally {
				flushReader.releaseLock();
			}
		}

		await this.sendCmd([CMD.AVERAGE_START]);

		this.isReading = true;
		this.isStopping = false;

		// Initialize a memory-efficient stream reader
		this.reader = this.port.readable.getReader({ mode: "byob" });

		const samplesPerOutput = Math.max(1, Math.floor(100000 / this.targetRate));
		let sum = 0, count = 0;

		const STAGING_SIZE = 1024 * 1024; 
		
		// Track the raw ArrayBuffer to maintain the stream reference during reads
		let streamBuffer = new ArrayBuffer(STAGING_SIZE);
		let stagingLen = 0;

		try {
			while (this.isReading) {
				let value, done;

				let view = new Uint8Array(streamBuffer, stagingLen, STAGING_SIZE - stagingLen);

				if (this.isStopping) {
					// Stream draining routine
					let timeoutId;
					try {
						const result = await Promise.race([
							this.reader.read(view),
							new Promise((_, reject) => {
								timeoutId = setTimeout(() => reject(new Error('timeout')), 50);
							})
						]);
						clearTimeout(timeoutId);
						value = result.value;
						done = result.done;
					} catch (e) {
						clearTimeout(timeoutId);
						if (e.message === 'timeout') break; 
						throw e; 
					}
				} else {
					// Standard continuous read
					const result = await this.reader.read(view);
					value = result.value;
					done = result.done;
				}

				if (done || !value) break;

				// Re-acquire the newly populated buffer as the previous reference detaches
				streamBuffer = value.buffer;
				stagingLen += value.byteLength;

				let dataView = new Uint8Array(streamBuffer, 0, stagingLen);
				let offset = 0;

				// Extract and process complete data packets
				while (offset + 4 <= stagingLen) {
					const raw = dataView[offset] +
						(dataView[offset + 1] << 8) +
						(dataView[offset + 2] << 16) +
						(dataView[offset + 3] * 16777216);
					offset += 4;

					const range = Math.min((raw >> 14) & 0x7, 4);
					const adcRaw = (raw & 0x3FFF) * 4;
					const counter = (raw >> 18) & 0x3F;
					const bits = (raw >> 24) & 0xFF;

					const uA = this._getAdcResult(range, adcRaw);

					// Sequence tracking and dropped packet detection
					if (this.expectedCounter === null) {
						this.expectedCounter = counter;
					} else if (counter !== this.expectedCounter) {
						const missingSamples = (counter - this.expectedCounter + 64) & 63;
						for (let i = 0; i < missingSamples; i++) {
							console.log("Lost");
							onData(uA, bits);
						}
					}
					this.expectedCounter = (counter + 1) & 63;

					// Apply downsampling if the target rate is lower than the hardware rate
					if (this.downsampleMethod === 'average') {
						sum += uA;
						count++;
						if (count >= samplesPerOutput) {
							onData(sum / count, bits);
							sum = 0; count = 0;
						}
					} else {
						if (count === 0) onData(uA, bits);
						count++;
						if (count >= samplesPerOutput) count = 0;
					}
				}

				// Shift any unprocessed byte remainders to the start of the buffer
				const remainderLen = stagingLen - offset;
				if (remainderLen > 0) {
					dataView.copyWithin(0, offset, stagingLen);
				}
				stagingLen = remainderLen;
			}
		} finally {
			if (this.reader) this.reader.releaseLock();
			this.isReading = false;
			this.isStopping = false;
		}
	}

	/**
	 * Halts the measurement loop and allows the hardware buffer to safely drain.
	 */
	async stopMeasuring() {
		this.isStopping = true; 
		await this.sendCmd([CMD.AVERAGE_STOP]);

		// Wait for the read loop to naturally drain the hardware buffer and exit
		let elapsed = 0;
		while (this.isReading && elapsed < 5000) {
			await new Promise(r => setTimeout(r, 50));
			elapsed += 50;
		}

		// Forceful cancellation fallback if the natural drain exceeds the timeout
		if (this.isReading && this.reader) {
			await this.reader.cancel().catch(() => { });
		}

		this.isReading = false;
		this.isStopping = false;
	}
}