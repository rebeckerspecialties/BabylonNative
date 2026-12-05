#pragma once

#include "XRTransformInput.h"

namespace Babylon
{
    namespace Plugins
    {
        class XRFrame : public Napi::ObjectWrap<XRFrame>
        {
            static constexpr auto JS_CLASS_NAME = "XRFrame";

        public:
            static void Initialize(Napi::Env env, const XRTransformInput& input);
            static Napi::Object New(const Napi::CallbackInfo& info);
            static Napi::Object WrapForScript(const Napi::Object& frame);

            XRFrame(const Napi::CallbackInfo& info);
            void Update(const Napi::Env& env, const std::shared_ptr<const xr::System::Session::Frame>& frame, double timestamp);
            void SetPoseAccess(bool active) { m_poseAccess = active; }
            // The pose factory returned by XRViewerPose::Initialize for this environment.
            void SetViewerPoseFactory(const Napi::Function& create)
            {
                m_createViewerPose = Napi::Persistent(create);
                m_currentEye = Napi::Persistent(create.Get("currentEye").As<Napi::Function>());
                m_sessionBrand = Napi::Persistent(Napi::Object::New(create.Env()));
            }
            int32_t CurrentEye(const Napi::Object& view, const std::shared_ptr<const xr::System::Session::Frame>& frame) const
            {
                if (!frame || m_frame != frame)
                    return -1;
                return m_currentEye.Value().Call({view, m_sessionBrand.Value(), Napi::Number::New(view.Env(), m_serial)}).As<Napi::Number>().Int32Value();
            }
            Napi::Promise CreateNativeAnchor(const Napi::CallbackInfo& info, xr::Pose pose, xr::NativeTrackablePtr nativeTrackable);
            Napi::Value DeclareNativeAnchor(const Napi::Env& env, xr::NativeAnchorPtr nativeAnchor);

            xr::System::Session::Frame::Plane& GetPlaneFromID(xr::System::Session::Frame::Plane::Identifier planeID)
            {
                return m_frame->GetPlaneByID(planeID);
            }

            xr::System::Session::Frame::Mesh& GetMeshFromID(xr::System::Session::Frame::Mesh::Identifier meshID)
            {
                return m_frame->GetMeshByID(meshID);
            }

            Napi::Value GetJSSceneObjectFromID(const Napi::CallbackInfo& info, const xr::System::Session::Frame::SceneObject::Identifier objectID);

        private:
            std::shared_ptr<const xr::System::Session::Frame> m_frame{};
            Napi::FunctionReference m_createViewerPose{};
            Napi::FunctionReference m_currentEye{};
            Napi::ObjectReference m_sessionBrand{};
            double m_serial{};
            XRTransformInput m_transformInput;
            XRViewerPoseCache m_viewerPoses{};
            std::vector<Napi::ObjectReference> m_trackedAnchors{};
            std::vector<Napi::ObjectReference> m_pendingAnchors{};
            std::unordered_map<xr::System::Session::Frame::Plane::Identifier, Napi::ObjectReference> m_trackedPlanes{};
            std::unordered_map<xr::System::Session::Frame::Mesh::Identifier, Napi::ObjectReference> m_trackedMeshes{};
            std::unordered_map<xr::System::Session::Frame::ImageTrackingResult::Identifier, Napi::ObjectReference> m_trackedImageIDToResultMap{};
            Napi::Reference<Napi::Array> m_imageTrackingResultsArray{};
            Napi::ObjectReference m_meshSet{};
            std::unordered_map<xr::System::Session::Frame::SceneObject::Identifier, Napi::ObjectReference> m_sceneObjects{};

            Napi::ObjectReference m_jsTransform{};
            XRRigidTransform& m_transform;
            Napi::ObjectReference m_jsPose{};
            Napi::ObjectReference m_jsJointPose{};

            bool m_hasBegunTracking{ false };
            bool m_poseAccess{};

            Napi::Value GetViewerPose(const Napi::CallbackInfo& info);
            Napi::Value GetPose(const Napi::CallbackInfo& info);
            Napi::Value GetPoseData(const Napi::CallbackInfo& info);
            Napi::Value GetJointPose(const Napi::CallbackInfo& info);
            Napi::Value FillPoses(const Napi::CallbackInfo& info);
            Napi::Value FillJointRadii(const Napi::CallbackInfo& info);

            // NativeXRFrame on the JS side expects getImageTrackingResults to be defined at XR initialization time.
            // This dummy implementation is a placeholder until WebXR Image Tracking support is completed: https://github.com/BabylonJS/BabylonNative/issues/619
            Napi::Value GetImageTrackingResults(const Napi::CallbackInfo& info)
            {
                return info.Env().Undefined();
            }

            Napi::Value GetHitTestResults(const Napi::CallbackInfo& info);
            std::optional<xr::Pose> LocateSpace(Napi::Value value) const;
            xr::Pose ViewerOrigin() const;
            Napi::Value CreateAnchor(const Napi::CallbackInfo& info);
            Napi::Value GetTrackedAnchors(const Napi::CallbackInfo& info);
            void PromotePendingAnchors();
            void UpdateAnchors();
            Napi::Value GetWorldInformation(const Napi::CallbackInfo& info);
            Napi::Value GetFeaturePointCloud(const Napi::CallbackInfo& info);
            void UpdateSceneObjects(const Napi::Env& env);
            void UpdatePlanes(const Napi::Env& env, double timestamp);
            void UpdateMeshes(const Napi::Env& env, double timestamp);
            void UpdateImageTrackingResults(const Napi::Env& env);
        };
    } // Plugins
} // Babylon
