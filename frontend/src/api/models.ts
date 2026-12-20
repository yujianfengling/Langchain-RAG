import apiClient from './axios';
import { ApiResponse } from '../types';

/**
 * 获取模型状态（回答模型列表与当前选择由 TutorWorkspace 消费）
 */
export const getModelStatus = async (): Promise<ApiResponse<any>> => {
  return apiClient.get('/models/status');
};
