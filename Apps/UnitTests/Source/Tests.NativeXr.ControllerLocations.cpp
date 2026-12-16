#include <XR.h>
#include <gtest/gtest.h>

TEST(XrControllerLocations, PartialTrackingNeverRemovesAnActiveInputOrExposesAnOldPose)
{
    using Source = xr::System::Session::Frame::InputSource;
    using State = Source::PoseState;
    Source source;
    xr::Space unrelated{};
    for (auto grip : {State::Located, State::Unlocated, State::Inactive})
    {
        for (auto aim : {State::Located, State::Unlocated, State::Inactive})
        {
            source.SetControllerPoseStates(grip, aim);
            EXPECT_EQ(source.TrackedThisFrame, grip != State::Inactive || aim != State::Inactive);
            EXPECT_EQ(source.GamepadTrackedThisFrame, source.TrackedThisFrame);
            EXPECT_EQ(source.HasUnavailableControllerPose(&source.GripSpace), grip != State::Located);
            EXPECT_EQ(source.HasUnavailableControllerPose(&source.AimSpace), aim != State::Located);
            EXPECT_FALSE(source.HasUnavailableControllerPose(&unrelated));
        }
    }
}

TEST(XrControllerLocations, UnboundUnlocatedControllerIsNotExposedAsPhantomInputSource)
{
    using Source = xr::System::Session::Frame::InputSource;
    using State = Source::PoseState;
    Source source;

    // Disconnected hand (XR_NULL_PATH interaction profile, active action but unlocated pose)
    // must remain inactive so runtimes like Quest OpenXR do not spawn a phantom generic controller.
    source.SetControllerPoseStates(State::Unlocated, State::Unlocated, false);
    EXPECT_FALSE(source.TrackedThisFrame);
    EXPECT_FALSE(source.GamepadTrackedThisFrame);
    EXPECT_TRUE(source.HasUnavailableControllerPose(&source.GripSpace));
    EXPECT_TRUE(source.HasUnavailableControllerPose(&source.AimSpace));

    // A genuinely located controller stays tracked even if no profile matched.
    source.SetControllerPoseStates(State::Located, State::Unlocated, false);
    EXPECT_TRUE(source.TrackedThisFrame);
    EXPECT_FALSE(source.HasUnavailableControllerPose(&source.GripSpace));
    EXPECT_TRUE(source.HasUnavailableControllerPose(&source.AimSpace));

    // A bound controller whose tracking is temporarily occluded stays connected.
    source.SetControllerPoseStates(State::Unlocated, State::Unlocated, true);
    EXPECT_TRUE(source.TrackedThisFrame);
    EXPECT_TRUE(source.HasUnavailableControllerPose(&source.GripSpace));
    EXPECT_TRUE(source.HasUnavailableControllerPose(&source.AimSpace));
}
