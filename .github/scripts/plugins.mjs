export const NODE = {
  'camera-ui-homekit': 'externals/hap',
  'camera-ui-onvif': 'externals/onvif',
  'camera-ui-ring': 'externals/ring',
  'camera-ui-eufy': 'externals/eufy-sdk',
  'camera-ui-apple-llm': '',
  'camera-ui-dahua': '',
  'camera-ui-hikvision': '',
  'camera-ui-homeassistant': '',
  'camera-ui-nika': '',
  'camera-ui-nvr': '',
  'camera-ui-shift-recap': '',
  'camera-ui-pamdiff': '',
  'camera-ui-rust-motion': '',
  'camera-ui-smtp': '',
  'camera-ui-telegram': '',
  'camera-ui-tuya': '',
  'camera-ui-wasm-motion': '',
  'camera-ui-yandex': '',
  'camera-ui-voice': '',
  'camera-ui-intercom': '',
  // the speech of VOICE and the intercom: not a plugin, built, linted and tested the same way
  'packages/vion-speech': '',
};

export const GO = {
  'camera-ui-reolink': 'externals/reolinkproxy',
};

export const RUNNERS = {
  'camera-ui-apple-llm': 'xcode-27',
};

// CI/publish python; plugins absent here use the default 3.13
// (openvino 2024.6 ships no cp313 wheels)
export const PYTHON_VERSIONS = {
  'camera-ui-openvino-legacy': '3.11',
};

export const PYTHON = [
  'camera-ui-audio-yamnet',
  'camera-ui-coral',
  'camera-ui-coreml',
  'camera-ui-ncnn',
  'camera-ui-onnx',
  'camera-ui-onnx-legacy',
  'camera-ui-opencl',
  'camera-ui-opencv',
  'camera-ui-openvino',
  'camera-ui-openvino-legacy',
  'camera-ui-wyze',
];
