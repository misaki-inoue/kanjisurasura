mock_provider "aws" {
  mock_data "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/example"
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn = "arn:aws:cloudfront::123456789012:distribution/EXAMPLE"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      arn = "arn:aws:s3:::kanjisurasura-site"
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }
}

run "only_prod_jobs_can_deploy_and_only_the_site" {
  assert {
    condition = (
      aws_iam_openid_connect_provider.github.url == "https://token.actions.githubusercontent.com" &&
      toset(aws_iam_openid_connect_provider.github.client_id_list) == toset(["sts.amazonaws.com"])
    )
    error_message = "The identity provider must be GitHub Actions with the AWS STS audience."
  }

  assert {
    condition = jsondecode(aws_iam_role.deploy_prod.assume_role_policy).Statement == [{
      Sid       = "AllowProdDeployJobs"
      Effect    = "Allow"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:misaki-inoue@134610121/kanjisurasura@1484225328:environment:prod"
        }
      }
    }]
    error_message = "Only jobs in this repository's prod environment may assume the deploy role."
  }

  assert {
    condition = {
      for s in jsondecode(aws_iam_role_policy.deploy_prod.policy).Statement :
      s.Sid => { actions = sort(flatten([s.Action])), resource = s.Resource }
      } == {
      ListSiteBucket      = { actions = tolist(["s3:ListBucket"]), resource = aws_s3_bucket.site.arn }
      WriteSiteFiles      = { actions = tolist(["s3:DeleteObject", "s3:PutObject"]), resource = "${aws_s3_bucket.site.arn}/*" }
      InvalidateSiteCache = { actions = tolist(["cloudfront:CreateInvalidation"]), resource = aws_cloudfront_distribution.site.arn }
    }
    error_message = "The deploy role may only list, write and delete site files and invalidate the site distribution."
  }
}
