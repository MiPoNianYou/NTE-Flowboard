import {
  KeyboardCode,
  KeyboardSensor,
  type KeyboardSensorProps,
  type SensorInstance,
} from '@dnd-kit/core'

export class EscapeGuardKeyboardSensor implements SensorInstance {
  static activators = KeyboardSensor.activators

  autoScrollEnabled: boolean

  private readonly keyboardSensor: KeyboardSensor

  constructor(props: KeyboardSensorProps) {
    const ownerDocument = props.activeNode.node.current?.ownerDocument ?? document
    const ownerWindow = ownerDocument.defaultView

    if (!ownerWindow) {
      this.keyboardSensor = new KeyboardSensor(props)
      this.autoScrollEnabled = this.keyboardSensor.autoScrollEnabled
      return
    }

    let isFinished = false
    const dragKeys = new Set<string>(Object.values(KeyboardCode))
    const pendingKeys: KeyboardEvent[] = []

    const removeCaptureListener = () =>
      ownerDocument.removeEventListener('keydown', captureDragKey, true)
    const finish = () => {
      isFinished = true
      removeCaptureListener()
    }
    const captureDragKey = (event: KeyboardEvent) => {
      if (event === props.event || !dragKeys.has(event.code)) return

      event.preventDefault()
      event.stopImmediatePropagation()
      pendingKeys.push(event)
    }

    ownerDocument.addEventListener('keydown', captureDragKey, true)
    try {
      this.keyboardSensor = new KeyboardSensor({
        ...props,
        onAbort: (id) => {
          finish()
          props.onAbort(id)
        },
        onCancel: () => {
          finish()
          props.onCancel()
        },
        onEnd: () => {
          finish()
          props.onEnd()
        },
      })
      this.autoScrollEnabled = this.keyboardSensor.autoScrollEnabled

      ownerWindow.setTimeout(async () => {
        removeCaptureListener()
        for (const event of pendingKeys) {
          if (isFinished) break
          ownerDocument.dispatchEvent(new ownerWindow.KeyboardEvent(event.type, event))
          await Promise.resolve()
        }
      }, 0)
    } catch (error) {
      finish()
      throw error
    }
  }
}
