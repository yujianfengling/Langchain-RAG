# api/routes/models.py
# 模型管理接口路由

from fastapi import APIRouter, HTTPException

from api.schemas.response_schema import SuccessResponse
from services.model_service import (
    get_model_provider,
    get_available_models,
    get_model_config,
    get_default_model,
    MODEL_PROVIDERS,
)
from config.models import get_model_api_key

router = APIRouter()


@router.get("/models")
async def get_models():
    """
    获取当前模型信息
    
    返回当前配置的LLM模型信息
    """
    try:
        default_model = get_default_model()
        config = get_model_config(default_model)
        
        return SuccessResponse(
            data={
                "provider": default_model,
                "model": config.get("model_name", default_model),
                "display_name": config.get("name", default_model),
                "base_url": config.get("base_url", ""),
                "has_api_key": bool(get_model_api_key(default_model)),
            },
            message="ok",
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取模型信息失败: {str(e)}")


@router.get("/models/status")
async def get_model_status():
    """
    获取模型状态
    
    检查LLM服务是否可用
    """
    try:
        # 检查所有模型的状态
        models_status = []
        for model_name in MODEL_PROVIDERS.keys():
            try:
                provider = get_model_provider(model_name)
                config = provider.config
                api_key = get_model_api_key(model_name)
                models_status.append({
                    "name": model_name,
                    "display_name": config.get("name", model_name),
                    "has_api_key": bool(api_key),
                    "available": bool(api_key),
                })
            except Exception as e:
                models_status.append({
                    "name": model_name,
                    "display_name": model_name,
                    "has_api_key": False,
                    "available": False,
                    "error": str(e),
                })
        
        return SuccessResponse(
            data={
                "default_model": get_default_model(),
                "models": models_status,
            },
            message="ok",
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取模型状态失败: {str(e)}")


@router.get("/models/available")
async def get_available_models_info():
    """
    获取可用模型信息
    
    返回所有可用的LLM模型信息
    """
    try:
        available_models = get_available_models()
        
        return SuccessResponse(
            data=available_models,
            message="ok",
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取可用模型信息失败: {str(e)}")