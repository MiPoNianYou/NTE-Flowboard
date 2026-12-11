import { useState, useLayoutEffect, useCallback, useRef } from 'react'
import type { TabType } from '../checklistContracts'

type AnimationState = 'hidden' | 'entering' | 'visible' | 'exiting' | 'fadingOut'

export function useHiddenSectionAnimation(isVisible: boolean, activeTab: TabType) {
  const [state, setState] = useState<AnimationState>(isVisible ? 'visible' : 'hidden')
  const previousTabRef = useRef(activeTab)
  const activeTabRef = useRef(activeTab)
  const isVisibleRef = useRef(isVisible)
  activeTabRef.current = activeTab
  isVisibleRef.current = isVisible

  useLayoutEffect(() => {
    if (previousTabRef.current !== activeTab) {
      previousTabRef.current = activeTab
      setState(isVisible ? 'visible' : 'hidden')
      return
    }
    if (isVisible && (state === 'hidden' || state === 'exiting' || state === 'fadingOut')) {
      setState('entering')
    } else if (!isVisible && (state === 'visible' || state === 'entering')) {
      setState('exiting')
    }
  }, [activeTab, isVisible, state])

  const onFrameEnter = useCallback(() => {
    if (activeTabRef.current === activeTab && isVisibleRef.current) setState('visible')
  }, [activeTab])

  const onContentExit = useCallback(() => {
    if (activeTabRef.current === activeTab && !isVisibleRef.current) setState('fadingOut')
  }, [activeTab])

  const onFrameExit = useCallback(() => {
    if (activeTabRef.current === activeTab && !isVisibleRef.current) setState('hidden')
  }, [activeTab])

  const frameOpacity = state === 'hidden' || state === 'fadingOut' ? 0 : 1
  const headerOpacity = state === 'fadingOut' || state === 'hidden' ? 0 : 1
  const shouldHide = state === 'hidden'
  const showContent = state === 'visible'

  return {
    state,
    frameOpacity,
    headerOpacity,
    shouldHide,
    showContent,
    onFrameEnter,
    onContentExit,
    onFrameExit,
  }
}
