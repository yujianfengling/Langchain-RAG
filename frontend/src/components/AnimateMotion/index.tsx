/**
 * 动画工具组件
 *
 * 教育系统风格：专业、柔和、不花哨
 * 使用方式：用包装器包裹现有组件，不改变任何内部逻辑
 */

import React from 'react';
import { motion } from 'framer-motion';

// ============ 聊天气泡弹入（快速柔和） ============
export const MessageBubble: React.FC<{ children: React.ReactNode; delay?: number; style?: React.CSSProperties; className?: string }> = ({ children, delay = 0, style, className }) => (
  <motion.div
    className={className}
    initial={{ opacity: 0, y: 10, scale: 0.98 }}
    animate={{ opacity: 1, y: 0, scale: 1 }}
    transition={{ 
      type: 'spring', 
      stiffness: 220, 
      damping: 26, 
      delay,
    }}
    style={{ minWidth: 0, maxWidth: '100%', ...style }}
  >
    {children}
  </motion.div>
);

// ============ 骨架屏加载 ============
export const SkeletonCard: React.FC<{ width?: string; height?: number }> = ({ width = '100%', height = 80 }) => (
  <motion.div
    style={{
      width,
      height,
      borderRadius: 10,
      background: 'linear-gradient(90deg, #f1f5f9 25%, #e2e8f0 50%, #f1f5f9 75%)',
      backgroundSize: '200% 100%',
    }}
    animate={{ backgroundPosition: ['200% 0', '-200% 0'] }}
    transition={{ duration: 1.0, repeat: Infinity, ease: 'linear' }}
  />
);
