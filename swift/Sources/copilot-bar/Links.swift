// The app's links to the recorder and the engine; none to localspeech, nothing here reads it. Made at first use (a global of main.swift
// exists only once the app has started), so a window can be drawn without the app around it.
let capture = Link("capture"), engine = Link("engine")
