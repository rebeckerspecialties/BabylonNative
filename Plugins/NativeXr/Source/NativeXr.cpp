#include <Babylon/Plugins/NativeXr.h>

#include <Babylon/JsRuntimeScheduler.h>

#include <XR.h>
#include <Babylon/Graphics/DeviceContext.h>


#include <napi/napi.h>

#include "Constants.h"
#include "PointerEvent.h"
#include "XRWebGLBinding.h"
#include "XRWebGLLayer.h"
#include "XRGPUBinding.h"
#include "XRGPUSubImage.h"
#include "XRProjectionLayer.h"
#include "XRRigidTransform.h"
#include "XRViewerPose.h"
#include "XRPose.h"
#include "XRRay.h"
#include "XRReferenceSpace.h"
#include "XRAnchor.h"
#include "XRHitTestSource.h"
#include "XRHitTestResult.h"
#include "XRPlane.h"
#include "XRMesh.h"
#include "XRHand.h"
#include "XRFrame.h"
#include "NativeXrImpl.h"
#include "XRSession.h"
#include "NativeWebXRRenderTarget.h"
#include "NativeRenderTargetProvider.h"
#include "XR.h"

// NativeXr implementation proper.
namespace Babylon
{
    namespace Plugins
    {
        NativeXr::NativeXr(std::shared_ptr<Impl> impl)
            : m_impl{std::move(impl)}
        {
        }

        NativeXr::~NativeXr()
        {
        }

        NativeXr BABYLON_API NativeXr::Initialize(Napi::Env env)
        {
            auto impl{std::make_shared<Impl>(env)};

            PointerEvent::Initialize(env);

            XRWebGLBinding::Initialize(env);
            XRWebGLLayer::Initialize(env);
            const auto snapshot = XRRigidTransform::Initialize(env);
            const auto input = CreateTransformInput(snapshot);
            const auto createViewerPose = XRViewerPose::Initialize(env, snapshot);
            XRPose::Initialize(env);
            XRReferenceSpace::Initialize(env, input);
            XRFrame::Initialize(env, input);
            XRHand::Initialize(env);
            XRPlane::Initialize(env);
            XRMesh::Initialize(env);
            XRAnchor::Initialize(env);
            XRHitTestSource::Initialize(env);
            XRHitTestResult::Initialize(env, input);
            XRRay::Initialize(env, input);
            XRSession::Initialize(env);
            XRGPUSubImage::Initialize(env);
            XRProjectionLayer::Initialize(env, input);
            XRGPUBinding::Initialize(env, input);
            NativeWebXRRenderTarget::Initialize(env);
            NativeRenderTargetProvider::Initialize(env);
            XR::Initialize(env, impl, createViewerPose);

            return {impl};
        }

        void NativeXr::UpdateWindow(void* windowPtr)
        {
            m_impl->UpdateWindow(windowPtr);
        }

        void NativeXr::SetSessionStateChangedCallback(std::function<void(bool)> callback)
        {
            m_impl->SetSessionStateChangedCallback(std::move(callback));
        }

        void NativeXr::ReleaseJavaScriptReferences()
        {
            m_impl->ReleaseJavaScriptReferences();
        }
    }
}
