import { createRoot } from 'react-dom/client'
import 'cesium/Build/Cesium/Widgets/widgets.css'
import './styles/app.css'
import { asset } from './utils/assets'
import { App } from './App'

Object.assign(window, { CESIUM_BASE_URL: asset('cesium/') })
createRoot(document.getElementById('root')!).render(<App />)

