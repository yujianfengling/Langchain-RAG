/** 统一的接口错误信息提取（此前 MaterialsPage/TasksPage/UploadDropzone 三份逐字节相同）。
 *  优先级：后端 message → detail（字符串）→ 异常 message → 兜底文案。
 *  带状态码语义的变体见 api/teacher.ts describeTeacherError、api/studentCourses.ts describeCourseError。 */
export const describeError = (e: unknown, fallback = '操作失败，请重试'): string => {
  const err = e as {
    response?: { data?: { message?: string; detail?: string } };
    message?: string;
  };
  const detail = err?.response?.data?.detail;
  return err?.response?.data?.message
    || (typeof detail === 'string' ? detail : '')
    || err?.message
    || fallback;
};
